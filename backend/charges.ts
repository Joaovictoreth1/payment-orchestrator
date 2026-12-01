import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { digest } from './auth.ts';
import { recordEvent } from './charge-events.ts';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';
import { invoiceLink } from './invoices.ts';
import type { Payment, Provider, ProviderResult, Status } from './providers.ts';
import { sandboxCheckoutUrl } from './providers.ts';
import { queueEvent } from './webhooks.ts';

export type Charge = Payment & {
  merchant_id: string; kind: 'charge' | 'payment_link'; provider: 'sandbox' | 'mercado_pago';
  status: Status | 'partially_refunded' | 'refunded'; checkout_url: string | null; provider_id: string | null;
  customer_id: string | null; refunded_cents: number;
  created_at: Date; updated_at: Date;
};
export type ChargeInput = Pick<Charge, 'kind' | 'provider' | 'method' | 'amount_cents' | 'payer_email'> & { customer_id?: string };
export type Providers = { sandbox: Provider; mercado_pago?: Provider };

export function publicCharge(row: Charge) {
  const { id, amount_cents, method, kind, provider, status, checkout_url, created_at, updated_at, customer_id, refunded_cents } = row;
  return { id, amount_cents, currency: 'BRL', method, kind, provider, status, checkout_url, created_at, updated_at, customer_id, refunded_cents };
}

export async function applyResult(db: Pool, charge: Charge, result: ProviderResult, encryptionKey: Buffer, baseUrl: string) {
  return await transaction(db, async (client) => {
    await client.query('SELECT id FROM subscriptions WHERE merchant_id = $1 AND current_charge_id = $2 FOR UPDATE', [charge.merchant_id, charge.id]);
    const locked = await client.query<Charge>(
      'SELECT * FROM charges WHERE id = $1 AND merchant_id = $2 FOR UPDATE', [charge.id, charge.merchant_id],
    );
    const old = locked.rows[0];
    if (!old || ['approved', 'declined', 'partially_refunded', 'refunded'].includes(old.status)
      || (result.status === 'unknown' && old.status !== 'processing')) return old;
    const { rows } = await client.query<Charge>(`
      UPDATE charges SET status = $3, provider_id = COALESCE($4, provider_id),
      checkout_url = COALESCE($5, checkout_url), updated_at = now()
      WHERE id = $1 AND merchant_id = $2 RETURNING *`,
    [charge.id, charge.merchant_id, result.status, result.provider_id ?? null, result.checkout_url ?? null]);
    if (old.status !== result.status) {
      await recordEvent(client, charge.merchant_id, charge.id, result.status === 'approved' && charge.method === 'PIX' ? 'paid' : result.status);
      await queueEvent(client, charge.merchant_id, 'charge.updated', publicCharge(rows[0]));
      if (result.status === 'approved') {
        const to = old.payer_email ?? (old.customer_id && (await client.query<{ email: string }>(
          'SELECT email FROM customers WHERE merchant_id = $1 AND id = $2', [old.merchant_id, old.customer_id])).rows[0]?.email);
        const amount = (old.amount_cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        if (to) await queueMail(client, encryptionKey, old.merchant_id, 'receipt:' + old.id, {
          to, subject: 'Comprovante de teste · Orquestrador',
          text: `Pagamento sandbox aprovado: ${amount}.\nCobrança: ${old.id}\nFatura PDF: ${invoiceLink(baseUrl, encryptionKey, old.id)}\nEste comprovante não representa dinheiro real.`,
        });
      }
      if (result.status === 'declined' || result.status === 'approved') {
        const status = result.status === 'declined' ? 'past_due' : 'active';
        const { rows: [subscription] } = await client.query<{ id: string; status: string; dunning_attempt: number }>(`
          UPDATE subscriptions SET status = $3,
            dunning_started_at = CASE WHEN $3 = 'past_due' THEN COALESCE(dunning_started_at, now()) END,
            dunning_at = CASE WHEN $3 = 'past_due' THEN COALESCE(dunning_at, now() + interval '1 day') END,
            dunning_attempt = CASE WHEN $3 = 'active' THEN 0 ELSE dunning_attempt END
          WHERE merchant_id = $1 AND current_charge_id = $2 AND status <> 'canceled'
          AND (status <> $3 OR ($3 = 'past_due' AND dunning_at IS NULL)) RETURNING id, status, dunning_attempt`,
        [charge.merchant_id, charge.id, status]);
        if (subscription) {
          await queueEvent(client, charge.merchant_id, `subscription.${status}`, { id: subscription.id, status }, null);
          if (status === 'past_due' && old.customer_id) {
            const to = old.payer_email ?? (await client.query<{ email: string }>(
              'SELECT email FROM customers WHERE merchant_id = $1 AND id = $2', [old.merchant_id, old.customer_id])).rows[0]?.email;
            if (to) await queueMail(client, encryptionKey, old.merchant_id, 'dunning:failed:' + old.id, {
              to, subject: 'Falha no pagamento de teste · Orquestrador',
              text: 'O pagamento sandbox da sua assinatura foi recusado. Novas tentativas serão agendadas.',
            });
          }
        }
      }
    }
    return rows[0];
  });
}

export async function createSandboxBillingCharge(client: PoolClient, baseUrl: string, merchant: string, customer: string, amount: number, key: Buffer) {
  const id = randomUUID();
  const { rows: [charge] } = await client.query<Charge>(`
    INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status, checkout_url, customer_id)
    VALUES ($1, $2, $3, 'PIX', 'sandbox', 'charge', $4, $5, $6) RETURNING *`,
  [id, merchant, amount, amount === 0 ? 'approved' : 'pending', amount === 0 ? null : sandboxCheckoutUrl(baseUrl, id, key), customer]);
  await recordEvent(client, merchant, id, 'created');
  if (amount > 0) await recordEvent(client, merchant, id, 'provider_submitted', { provider: 'sandbox' });
  await recordEvent(client, merchant, id, amount === 0 ? 'paid' : 'pending');
  if (amount === 0) {
    const { rows: [person] } = await client.query<{ email: string }>('SELECT email FROM customers WHERE merchant_id = $1 AND id = $2', [merchant, customer]);
    if (person?.email) await queueMail(client, key, merchant, 'receipt:' + id, {
      to: person.email, subject: 'Comprovante de teste · Orquestrador',
      text: `Período sandbox de valor zero.\nFatura PDF: ${invoiceLink(baseUrl, key, id)}\nEste comprovante não representa dinheiro real.`,
    });
  }
  await queueEvent(client, merchant, 'charge.created', publicCharge(charge));
  return charge;
}

export async function createCharge(db: Pool, providers: Providers, merchant: string, key: string, input: ChargeInput, encryptionKey: Buffer, baseUrl: string) {
  const hash = digest(JSON.stringify(input));
  const { charge, created, conflict, customerMissing } = await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${merchant}:${key}`]);
    const existing = await client.query<Charge & { request_hash: string }>(`
      SELECT c.*, i.request_hash FROM idempotency_keys i
      JOIN charges c ON c.id = i.charge_id AND c.merchant_id = i.merchant_id
      WHERE i.merchant_id = $1 AND i.key = $2`, [merchant, key]);
    if (existing.rows[0]) return { charge: existing.rows[0], created: false, conflict: existing.rows[0].request_hash !== hash };
    if (input.customer_id && !(await client.query('SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2', [merchant, input.customer_id])).rowCount) {
      return { customerMissing: true };
    }
    if (!providers[input.provider]) return {};
    const { rows } = await client.query<Charge>(`
      INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status, payer_email, customer_id)
      VALUES ($1, $2, $3, $4, $5, $6, 'processing', $7, $8) RETURNING *`,
    [randomUUID(), merchant, input.amount_cents, input.method, input.provider, input.kind, input.payer_email, input.customer_id ?? null]);
    await client.query('INSERT INTO idempotency_keys VALUES ($1, $2, $3, $4)', [merchant, key, hash, rows[0].id]);
    await recordEvent(client, merchant, rows[0].id, 'created');
    await queueEvent(client, merchant, 'charge.created', publicCharge(rows[0]));
    return { charge: rows[0], created: true };
  });
  if (!charge || !created) return { charge, created, conflict, customerMissing };
  await transaction(db, (client) => recordEvent(client, merchant, charge.id, 'provider_submitted', { provider: charge.provider }));
  const provider = providers[charge.provider]!;
  let result: ProviderResult;
  try {
    result = await provider.create(charge);
  } catch {
    result = { status: 'unknown' };
  }
  return { charge: await applyResult(db, charge, result, encryptionKey, baseUrl), created };
}

export async function reconcileOne(db: Pool, providers: Providers, encryptionKey: Buffer, baseUrl: string) {
  const { rows } = await db.query<Charge>(`
    UPDATE charges SET updated_at = now() WHERE id = (
      SELECT id FROM charges WHERE (status = 'processing' AND updated_at < now() - interval '30 seconds')
        OR (provider = 'mercado_pago' AND status IN ('unknown', 'pending') AND updated_at < now() - interval '60 seconds')
      ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED
    ) RETURNING *`);
  const charge = rows[0];
  if (!charge) return;
  const provider = providers[charge.provider];
  let result: ProviderResult | undefined;
  try {
    // A local checkout has no external side effects and can be recreated safely.
    result = charge.provider === 'sandbox' ? await provider?.create(charge) : await provider?.reconcile(charge);
  } catch {
    // A failed status read cannot tell us whether money moved.
  }
  if (result || charge.status === 'processing') await applyResult(db, charge, result ?? { status: 'unknown' }, encryptionKey, baseUrl);
}
