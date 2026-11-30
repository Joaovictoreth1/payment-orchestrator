import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { digest } from './auth.ts';
import { transaction } from './db.ts';
import type { Payment, Provider, ProviderResult, Status } from './providers.ts';
import { queueEvent } from './webhooks.ts';

export type Charge = Payment & {
  merchant_id: string; kind: 'charge' | 'payment_link'; provider: 'sandbox' | 'mercado_pago';
  status: Status; checkout_url: string | null; provider_id: string | null;
  created_at: Date; updated_at: Date;
};
export type ChargeInput = Pick<Charge, 'kind' | 'provider' | 'method' | 'amount_cents' | 'payer_email'>;
export type Providers = { sandbox: Provider; mercado_pago?: Provider };

export function publicCharge(row: Charge) {
  const { id, amount_cents, method, kind, provider, status, checkout_url, created_at, updated_at } = row;
  return { id, amount_cents, currency: 'BRL', method, kind, provider, status, checkout_url, created_at, updated_at };
}

export async function applyResult(db: Pool, charge: Charge, result: ProviderResult) {
  return await transaction(db, async (client) => {
    const locked = await client.query<Charge>(
      'SELECT * FROM charges WHERE id = $1 AND merchant_id = $2 FOR UPDATE', [charge.id, charge.merchant_id],
    );
    const old = locked.rows[0];
    if (!old || old.status === 'approved' || old.status === 'declined'
      || (result.status === 'unknown' && old.status !== 'processing')) return old;
    const { rows } = await client.query<Charge>(`
      UPDATE charges SET status = $3, provider_id = COALESCE($4, provider_id),
      checkout_url = COALESCE($5, checkout_url), updated_at = now()
      WHERE id = $1 AND merchant_id = $2 RETURNING *`,
    [charge.id, charge.merchant_id, result.status, result.provider_id ?? null, result.checkout_url ?? null]);
    if (old.status !== result.status) await queueEvent(client, charge.merchant_id, 'charge.updated', publicCharge(rows[0]));
    return rows[0];
  });
}

export async function createCharge(db: Pool, providers: Providers, merchant: string, key: string, input: ChargeInput) {
  const hash = digest(JSON.stringify(input));
  const { charge, created, conflict } = await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${merchant}:${key}`]);
    const existing = await client.query<Charge & { request_hash: string }>(`
      SELECT c.*, i.request_hash FROM idempotency_keys i
      JOIN charges c ON c.id = i.charge_id AND c.merchant_id = i.merchant_id
      WHERE i.merchant_id = $1 AND i.key = $2`, [merchant, key]);
    if (existing.rows[0]) return { charge: existing.rows[0], created: false, conflict: existing.rows[0].request_hash !== hash };
    if (!providers[input.provider]) return {};
    const { rows } = await client.query<Charge>(`
      INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status, payer_email)
      VALUES ($1, $2, $3, $4, $5, $6, 'processing', $7) RETURNING *`,
    [randomUUID(), merchant, input.amount_cents, input.method, input.provider, input.kind, input.payer_email]);
    await client.query('INSERT INTO idempotency_keys VALUES ($1, $2, $3, $4)', [merchant, key, hash, rows[0].id]);
    await queueEvent(client, merchant, 'charge.created', publicCharge(rows[0]));
    return { charge: rows[0], created: true };
  });
  if (!charge || !created) return { charge, created, conflict };
  const provider = providers[charge.provider]!;
  let result: ProviderResult;
  try {
    result = await provider.create(charge);
  } catch {
    result = { status: 'unknown' };
  }
  return { charge: await applyResult(db, charge, result), created };
}

export async function reconcileOne(db: Pool, providers: Providers) {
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
  if (result || charge.status === 'processing') await applyResult(db, charge, result ?? { status: 'unknown' });
}
