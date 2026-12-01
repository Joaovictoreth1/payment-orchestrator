import { createHmac, timingSafeEqual } from 'node:crypto';

export type Status = 'processing' | 'pending' | 'approved' | 'declined' | 'unknown';
export type Payment = {
  id: string;
  amount_cents: number;
  method: 'PIX' | 'CARD' | 'BOLETO';
  payer_email: string | null;
};
export type ProviderResult = {
  status: Status;
  provider_id?: string;
  checkout_url?: string;
};
export type RefundResult = { status: 'approved' | 'pending' | 'failed'; provider_id?: string };
export interface Provider {
  create(payment: Payment): Promise<ProviderResult>;
  reconcile(payment: Payment): Promise<ProviderResult | undefined>;
  refund?(paymentId: string, amountCents: number, key: string): Promise<RefundResult>;
  reconcileRefund?(paymentId: string, amountCents: number, key: string, refundId: string | null): Promise<RefundResult>;
}

const checkoutSignature = (key: Buffer, id: string) => createHmac('sha256', key).update('sandbox-checkout:v1:' + id).digest('base64url');

export function sandboxCheckoutUrl(baseUrl: string, id: string, key: Buffer) {
  return `${baseUrl}/checkout/${id}.${checkoutSignature(key, id)}`;
}

export function validSandboxCheckout(id: string, signature: string, key: Buffer) {
  return /^[\w-]{43}$/.test(signature) && timingSafeEqual(Buffer.from(signature), Buffer.from(checkoutSignature(key, id)));
}

export function sandbox(baseUrl: string, key: Buffer): Provider {
  return {
    async create({ id }) {
      return { status: 'pending', checkout_url: sandboxCheckoutUrl(baseUrl, id, key) };
    },
    async reconcile() {
      return undefined;
    },
    async refund(_paymentId, _amountCents, key) {
      return { status: 'approved', provider_id: key };
    },
  };
}

type MercadoPayment = {
  id: number | string;
  status: string;
  external_reference: string;
  transaction_amount: number;
  currency_id: string;
  payment_method_id: string;
  point_of_interaction?: { transaction_data?: { ticket_url?: string } };
};
type MercadoRefund = { id?: number | string; payment_id?: number | string; amount: number; status: string };

export class MercadoPago implements Provider {
  private readonly accessToken: string;
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(accessToken: string, baseUrl: string, fetcher = fetch) {
    this.accessToken = accessToken;
    this.baseUrl = baseUrl;
    this.fetcher = fetcher;
  }

  private async request<T>(path: string, key?: string, data?: object): Promise<T> {
    const response = await this.fetcher(`https://api.mercadopago.com${path}`, {
      method: data ? 'POST' : 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        ...(data ? { 'Content-Type': 'application/json', 'X-Idempotency-Key': key! } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`Mercado Pago HTTP ${response.status}`);
    return await response.json() as T;
  }

  private result(payment: Payment, remote: MercadoPayment): ProviderResult {
    if (
      remote.external_reference !== payment.id || remote.currency_id !== 'BRL'
      || Math.round(remote.transaction_amount * 100) !== payment.amount_cents
      || (remote.payment_method_id === 'pix') !== (payment.method === 'PIX')
    ) throw new Error('Unexpected Mercado Pago payment');

    const url = remote.point_of_interaction?.transaction_data?.ticket_url;
    return {
      status: remote.status === 'approved' ? 'approved'
        : ['rejected', 'cancelled'].includes(remote.status) ? 'declined' : 'pending',
      provider_id: String(remote.id),
      ...(url ? { checkout_url: this.checkoutUrl(url) } : {}),
    };
  }

  private checkoutUrl(url: string) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !/(^|\.)mercadopago\.com(\.br)?$/.test(parsed.hostname)
      || parsed.username || parsed.password || parsed.port) throw new Error('Invalid Mercado Pago checkout URL');
    return parsed.href;
  }

  async create(payment: Payment): Promise<ProviderResult> {
    const notification_url = `${this.baseUrl}/webhooks/mercado-pago`;
    const amount = payment.amount_cents / 100;
    if (payment.method === 'PIX') {
      const remote = await this.request<MercadoPayment>('/v1/payments', payment.id, {
        transaction_amount: amount, description: 'Cobrança de teste', payment_method_id: 'pix',
        payer: { email: payment.payer_email }, external_reference: payment.id, notification_url,
      });
      return this.result(payment, remote);
    }
    const preference = await this.request<{ id: string; sandbox_init_point: string }>(
      '/checkout/preferences', payment.id, {
        items: [{ title: 'Cobrança de teste', quantity: 1, unit_price: amount, currency_id: 'BRL' }],
        payment_methods: { excluded_payment_types: [
          { id: 'bank_transfer' }, { id: 'ticket' }, { id: 'debit_card' }, { id: 'prepaid_card' }, { id: 'atm' },
        ] },
        external_reference: payment.id, notification_url,
      },
    );
    return { status: 'pending', provider_id: preference.id, checkout_url: this.checkoutUrl(preference.sandbox_init_point) };
  }

  async reconcile(payment: Payment): Promise<ProviderResult | undefined> {
    const query = new URLSearchParams({ external_reference: payment.id, sort: 'date_created', criteria: 'desc' });
    if (payment.method === 'PIX') {
      const { results } = await this.request<{ results: MercadoPayment[] }>(`/v1/payments/search?${query}`);
      const latest = results.find((item) => item.status === 'approved') ?? results[0];
      return latest ? this.result(payment, latest) : undefined;
    }
    // A rejected Checkout Pro attempt does not close the preference.
    query.set('status', 'approved');
    const { results } = await this.request<{ results: MercadoPayment[] }>(`/v1/payments/search?${query}`);
    return results[0] ? this.result(payment, results[0]) : undefined;
  }

  getPayment(id: string) {
    return this.request<MercadoPayment>(`/v1/payments/${encodeURIComponent(id)}`);
  }

  async refund(paymentId: string, amountCents: number, key: string): Promise<RefundResult> {
    const result = await this.request<MercadoRefund>(
      this.refundsPath(paymentId), key, { amount: amountCents / 100 },
    );
    return this.refundResult(result, paymentId, amountCents);
  }

  async reconcileRefund(paymentId: string, amountCents: number, key: string, refundId: string | null): Promise<RefundResult> {
    if (refundId === null) return this.refund(paymentId, amountCents, key);
    const result = await this.request<MercadoRefund>(`${this.refundsPath(paymentId)}/${encodeURIComponent(refundId)}`);
    if (String(result.id) !== refundId) throw new Error('Unexpected Mercado Pago refund ID');
    return this.refundResult(result, paymentId, amountCents);
  }

  private refundsPath(paymentId: string) {
    return `/v1/payments/${encodeURIComponent(paymentId)}/refunds`;
  }

  private refundResult(result: MercadoRefund, paymentId: string, amountCents: number): RefundResult {
    if (Math.round(result.amount * 100) !== amountCents || result.id == null
      || (result.payment_id != null && String(result.payment_id) !== paymentId)) {
      throw new Error('Unexpected Mercado Pago refund');
    }
    const status = result.status === 'approved' ? 'approved' : result.status === 'rejected' ? 'failed' : 'pending';
    return { status, provider_id: String(result.id) };
  }

  webhookResult(payment: Payment, remote: MercadoPayment): ProviderResult {
    const result = this.result(payment, remote);
    return payment.method === 'CARD' && result.status === 'declined' ? { ...result, status: 'pending' } : result;
  }
}

export function validMercadoSignature(
  secret: string, signature: string | undefined, requestId: string | undefined, dataId: string, now = Date.now(),
) {
  const fields = new Map(signature?.split(',').map((field) => field.trim().split('=', 2) as [string, string]));
  const timestamp = fields.get('ts');
  const signatureHex = fields.get('v1');
  if (!requestId || !/^\d+$/.test(dataId) || !timestamp || !/^\d{10,13}$/.test(timestamp)
    || !signatureHex || !/^[a-f0-9]{64}$/i.test(signatureHex)) return false;
  const ms = timestamp.length === 13 ? Number(timestamp) : Number(timestamp) * 1000;
  if (Math.abs(now - ms) > 300_000) return false;
  const expected = createHmac('sha256', secret)
    .update(`id:${dataId};request-id:${requestId};ts:${timestamp};`).digest();
  return timingSafeEqual(expected, Buffer.from(signatureHex, 'hex'));
}
