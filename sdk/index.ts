import type { Operations } from './types.ts';
export type { Schemas } from './types.ts';

type Body<K extends keyof Operations> = Operations[K]['body'];
type Result<K extends keyof Operations> = Operations[K]['result'];
type Page = { limit?: number; offset?: number };
type TagPage = Page & { tag?: string };

export class PaymentApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfter: string | null;

  constructor(response: Response, payload?: unknown) {
    const fields = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    super(typeof fields.error === 'string' ? fields.error : `Payment API returned HTTP ${response.status}`);
    this.name = 'PaymentApiError';
    this.status = response.status;
    this.code = typeof fields.code === 'string' ? fields.code : undefined;
    this.retryAfter = response.headers.get('retry-after');
  }
}

export function createPaymentClient({ baseUrl, apiKey, fetch: send = globalThis.fetch }:
{ baseUrl: string; apiKey: string; fetch?: typeof globalThis.fetch }) {
  const root = new URL('/api/v1/', baseUrl);
  if (root.protocol !== 'https:' && !(root.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(root.hostname))) {
    throw new Error('Use HTTPS or a local sandbox URL');
  }
  async function request<K extends keyof Operations>(operation: K,
    { id, page, body, key, customerId }: { id?: string; page?: TagPage; body?: Body<K>; key?: string; customerId?: string } = {}): Promise<Result<K>> {
    const [method, path] = operation.split(' ');
    if (path.includes('{id}') && (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) {
      throw new Error('Expected a UUID');
    }
    const url = new URL(path.replace('{id}', () => id ?? ''), root);
    if (page?.limit !== undefined) url.searchParams.set('limit', String(page.limit));
    if (page?.offset !== undefined) url.searchParams.set('offset', String(page.offset));
    if (page?.tag !== undefined) url.searchParams.set('tag', page.tag);
    if (customerId !== undefined) url.searchParams.set('customer_id', customerId);
    const response = await send(url, { method, redirect: 'error', headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key === undefined ? {} : { 'Idempotency-Key': key }),
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new PaymentApiError(response, await response.json().catch(() => undefined));
    return (response.status === 204 ? undefined : path.endsWith('.csv') ? await response.text() : await response.json()) as Result<K>;
  }
  return {
    revenueRecognition: {
      get: () => request('GET revenue-recognition'),
      csv: () => request('GET revenue-recognition.csv'),
    },
    sandboxOnboarding: {
      get: () => request('GET sandbox-onboarding'),
    },
    dunningSettings: {
      get: () => request('GET dunning-settings'),
      update: (body: Body<'PUT dunning-settings'>) => request('PUT dunning-settings', { body }),
    },
    billingEmailTemplates: {
      list: () => request('GET billing-email-templates'),
      update: (body: Body<'PUT billing-email-templates'>) => request('PUT billing-email-templates', { body }),
    },
    payouts: {
      create: (body: Body<'POST payouts'>, key: string) => request('POST payouts', { body, key }),
    },
    webhookEndpoints: {
      list: () => request('GET webhook-endpoints'),
    },
    invoices: {
      host: (id: string) => request('POST invoices/{id}/hosted', { id }),
    },
    quotes: {
      list: (page?: Page) => request('GET quotes', { page }),
      create: (body: Body<'POST quotes'>, key: string) => request('POST quotes', { body, key }),
      convert: (id: string) => request('POST quotes/{id}/convert', { id }),
    },
    creditNotes: {
      list: (page?: Page) => request('GET credit-notes', { page }),
      create: (body: Body<'POST credit-notes'>, key: string) => request('POST credit-notes', { body, key }),
    },
    savedCards: {
      list: (customerId: string, page?: Page) => request('GET saved-cards', { customerId, page }),
      create: (body: Body<'POST saved-cards'>, key: string) => request('POST saved-cards', { body, key }),
      revoke: (id: string) => request('DELETE saved-cards/{id}', { id }),
      charge: (id: string, body: Body<'POST saved-cards/{id}/charges'>, key: string) =>
        request('POST saved-cards/{id}/charges', { id, body, key }),
    },
    catalogProducts: {
      list: (page?: Page) => request('GET catalog-products', { page }),
      get: (id: string) => request('GET catalog-products/{id}', { id }),
      create: (body: Body<'POST catalog-products'>, key: string) => request('POST catalog-products', { body, key }),
      archive: (id: string) => request('DELETE catalog-products/{id}', { id }),
    },
    catalogPrices: {
      list: (page?: Page) => request('GET catalog-prices', { page }),
      get: (id: string) => request('GET catalog-prices/{id}', { id }),
      create: (body: Body<'POST catalog-prices'>, key: string) => request('POST catalog-prices', { body, key }),
      archive: (id: string) => request('DELETE catalog-prices/{id}', { id }),
    },
    promotionCodes: {
      list: (page?: Page) => request('GET promotion-codes', { page }),
      create: (body: Body<'POST promotion-codes'>, key: string) => request('POST promotion-codes', { body, key }),
      archive: (id: string) => request('DELETE promotion-codes/{id}', { id }),
    },
    catalogPaymentLinks: {
      list: (page?: Page) => request('GET catalog-payment-links', { page }),
      create: (body: Body<'POST catalog-payment-links'>, key: string) => request('POST catalog-payment-links', { body, key }),
      archive: (id: string) => request('DELETE catalog-payment-links/{id}', { id }),
    },
    checkoutSessions: {
      list: (page?: Page) => request('GET checkout-sessions', { page }),
      get: (id: string) => request('GET checkout-sessions/{id}', { id }),
      create: (body: Body<'POST checkout-sessions'>, key: string) => request('POST checkout-sessions', { body, key }),
    },
    sandboxTestClock: {
      get: () => request('GET sandbox-test-clock'),
      advance: (body: Body<'PUT sandbox-test-clock'>) => request('PUT sandbox-test-clock', { body }),
    },
    charges: {
      list: (page?: TagPage) => request('GET charges', { page }),
      get: (id: string) => request('GET charges/{id}', { id }),
      create: (body: Body<'POST charges'>, key: string) => request('POST charges', { body, key }),
      tagSelected: (body: Body<'POST charge-batch-tags'>) => request('POST charge-batch-tags', { body }),
      refundSelected: (body: Body<'POST charge-batch-refunds'>, key: string) => request('POST charge-batch-refunds', { body, key }),
      setMetadata: (id: string, body: Body<'PUT charges/{id}/metadata'>) => request('PUT charges/{id}/metadata', { id, body }),
    },
    paymentLinks: {
      list: (page?: Page) => request('GET payment-links', { page }),
      get: (id: string) => request('GET payment-links/{id}', { id }),
      create: (body: Body<'POST payment-links'>, key: string) => request('POST payment-links', { body, key }),
    },
    refunds: {
      create: (id: string, body: Body<'POST charges/{id}/refunds'>, key: string) => request('POST charges/{id}/refunds', { id, body, key }),
    },
    disputes: {
      open: (chargeId: string) => request('POST charges/{id}/disputes', { id: chargeId }),
    },
    customers: {
      list: (page?: TagPage) => request('GET customers', { page }),
      get: (id: string, page?: Page) => request('GET customers/{id}', { id, page }),
      create: (body: Body<'POST customers'>) => request('POST customers', { body }),
      setTaxId: (id: string, body: Body<'PUT customers/{id}/tax-id'>) => request('PUT customers/{id}/tax-id', { id, body }),
      setMetadata: (id: string, body: Body<'PUT customers/{id}/metadata'>) => request('PUT customers/{id}/metadata', { id, body }),
    },
    plans: {
      list: (page?: Page) => request('GET plans', { page }),
      get: (id: string) => request('GET plans/{id}', { id }),
      create: (body: Body<'POST plans'>) => request('POST plans', { body }),
    },
    subscriptions: {
      list: (page?: Page) => request('GET subscriptions', { page }),
      get: (id: string) => request('GET subscriptions/{id}', { id }),
      create: (body: Body<'POST subscriptions'>) => request('POST subscriptions', { body }),
      cancel: (id: string) => request('POST subscriptions/{id}/cancel', { id }),
      pause: (id: string, body: Body<'POST subscriptions/{id}/pause'>, key: string) =>
        request('POST subscriptions/{id}/pause', { id, body, key }),
      resume: (id: string, key: string) => request('POST subscriptions/{id}/resume', { id, key }),
      previewPlanChange: (id: string, body: Body<'POST subscriptions/{id}/plan-change-preview'>) =>
        request('POST subscriptions/{id}/plan-change-preview', { id, body }),
      changePlan: (id: string, body: Body<'POST subscriptions/{id}/plan-changes'>, key: string) =>
        request('POST subscriptions/{id}/plan-changes', { id, body, key }),
      listUsage: (id: string, page?: Page) => request('GET subscriptions/{id}/usage-records', { id, page }),
      recordUsage: (id: string, body: Body<'POST subscriptions/{id}/usage-records'>, key: string) =>
        request('POST subscriptions/{id}/usage-records', { id, body, key }),
    },
    coupons: {
      list: (page?: Page) => request('GET coupons', { page }),
      get: (id: string) => request('GET coupons/{id}', { id }),
      create: (body: Body<'POST coupons'>) => request('POST coupons', { body }),
      update: (id: string, body: Body<'PUT coupons/{id}'>) => request('PUT coupons/{id}', { id, body }),
      archive: (id: string) => request('DELETE coupons/{id}', { id }),
    },
  };
}

export async function verifyWebhookSignature(secret: string, signature: string, body: Uint8Array<ArrayBuffer> | string,
  { now = Math.floor(Date.now() / 1000), toleranceSeconds = 300 } = {}) {
  const [, timestamp, digest] = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(signature) ?? [];
  if (!digest || !Number.isSafeInteger(Number(timestamp)) || !Number.isFinite(now)
    || !Number.isFinite(toleranceSeconds) || toleranceSeconds < 0 || Math.abs(now - Number(timestamp)) > toleranceSeconds) return false;
  const encoder = new TextEncoder();
  const payload = typeof body === 'string' ? encoder.encode(body) : body;
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + payload.length);
  message.set(prefix);
  message.set(payload, prefix.length);
  const mac = Uint8Array.from(digest.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, mac, message);
}
