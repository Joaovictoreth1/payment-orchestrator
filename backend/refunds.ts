import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { recordEvent } from './charge-events.ts';
import { publicCharge, type Charge, type Providers } from './charges.ts';
import { transaction } from './db.ts';
import { queueEvent } from './webhooks.ts';

type Refund = {
  id: string; charge_id: string; amount_cents: number; requested_cents: number | null;
  status: 'pending' | 'approved' | 'failed'; created_at: Date;
};

export function publicRefund({ id, charge_id, amount_cents, status, created_at }: Refund) {
  return { id, charge_id, amount_cents, currency: 'BRL', status, created_at };
}

export async function refundCharge(db: Pool, providers: Providers, merchant: string, id: string, key: string, requested: number | null) {
  const { refund, charge, error } = await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`refund:${merchant}:${key}`]);
    const { rows: [charge] } = await client.query<Charge>(
      "SELECT * FROM charges WHERE merchant_id = $1 AND id = $2 AND kind = 'charge' FOR UPDATE", [merchant, id],
    );
    if (!charge) return { error: 'missing' as const };
    const { rows: [existing] } = await client.query<Refund>('SELECT * FROM refunds WHERE merchant_id = $1 AND idempotency_key = $2', [merchant, key]);
    if (existing) return existing.charge_id === id && existing.requested_cents === requested
      ? { refund: existing } : { error: 'conflict' as const };
    if (charge.status !== 'approved' && charge.status !== 'partially_refunded') return { error: 'balance' as const };
    const { rows: [reserved] } = await client.query<{ cents: number }>(`
      SELECT COALESCE(sum(amount_cents), 0)::int AS cents FROM refunds
      WHERE merchant_id = $1 AND charge_id = $2 AND status IN ('pending','approved')`, [merchant, id]);
    const remaining = charge.amount_cents - reserved.cents;
    const amount = requested ?? remaining;
    if (amount > remaining || amount < 1) return { error: 'balance' as const };
    if (!providers[charge.provider]?.refund || (charge.provider !== 'sandbox' && !charge.provider_id)) return { error: 'unavailable' as const };
    const { rows: [refund] } = await client.query<Refund>(`
      INSERT INTO refunds (id, merchant_id, charge_id, idempotency_key, requested_cents, amount_cents, status)
      VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING *`, [randomUUID(), merchant, id, key, requested, amount]);
    return { refund, charge };
  });
  if (!refund || !charge) return { refund, error, created: false };

  let result;
  try {
    result = await providers[charge.provider]!.refund!(charge.provider_id ?? charge.id, refund.amount_cents, refund.id);
  } catch {
    return { refund, created: true };
  }
  const updated = await transaction(db, async (client) => {
    await client.query('SELECT 1 FROM charges WHERE merchant_id = $1 AND id = $2 FOR UPDATE', [merchant, id]);
    const { rows: [row] } = await client.query<Refund>(`
      UPDATE refunds SET status = $3, provider_id = $4 WHERE merchant_id = $1 AND id = $2 RETURNING *`,
    [merchant, refund.id, result.status, result.provider_id ?? null]);
    if (row.status === 'approved') {
      const { rows: [payment] } = await client.query<Charge>(`
        UPDATE charges SET refunded_cents = refunded_cents + $3, updated_at = now(),
          status = CASE WHEN refunded_cents + $3 = amount_cents THEN 'refunded' ELSE 'partially_refunded' END
        WHERE merchant_id = $1 AND id = $2 RETURNING *`, [merchant, id, row.amount_cents]);
      await recordEvent(client, merchant, id, 'refunded', { refund_id: row.id, amount_cents: row.amount_cents });
      await queueEvent(client, merchant, 'charge.refunded', { ...publicCharge(payment), refund: publicRefund(row) });
    }
    return row;
  });
  return { refund: updated, created: true };
}
