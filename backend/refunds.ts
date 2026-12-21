import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { recordEvent } from './charge-events.ts';
import { publicCharge, type Charge, type Providers } from './charges.ts';
import { transaction } from './db.ts';
import { refundBlockedByDispute } from './disputes.ts';
import type { RefundResult } from './providers.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Refund = {
  id: string; charge_id: string; amount_cents: number; requested_cents: number | null;
  status: 'pending' | 'approved' | 'failed'; created_at: Date; provider_id: string | null;
};

export function publicRefund({ id, charge_id, amount_cents, status, created_at }: Refund) {
  return { id, charge_id, amount_cents, currency: 'BRL', status, created_at };
}

export async function refundCharge(db: Pool, providers: Providers, merchant: string, id: string, key: string, requested: number | null, actor: Actor) {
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
    if (await refundBlockedByDispute(client, merchant, id)) return { error: 'balance' as const };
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
    await audit(client, merchant, actor, 'refund.requested', refund.id);
    return { refund, charge };
  });
  if (!refund || !charge) return { refund, error, created: false };

  let result;
  try {
    result = await providers[charge.provider]!.refund!(charge.provider_id ?? charge.id, refund.amount_cents, refund.id);
  } catch {
    return { refund, created: true };
  }
  const updated = await applyRefundResult(db, merchant, id, refund.id, result);
  return { refund: updated, created: true };
}

async function applyRefundResult(db: Pool, merchant: string, id: string, refundId: string, result: RefundResult) {
  return transaction(db, async (client) => {
    await client.query('SELECT 1 FROM charges WHERE merchant_id = $1 AND id = $2 FOR UPDATE', [merchant, id]);
    const { rows: [row] } = await client.query<Refund>(`
      UPDATE refunds SET status = $4, provider_id = COALESCE($5, provider_id)
      WHERE merchant_id = $1 AND charge_id = $2 AND id = $3 AND status = 'pending' RETURNING *`,
    [merchant, id, refundId, result.status, result.provider_id ?? null]);
    if (!row) return (await client.query<Refund>(
      'SELECT * FROM refunds WHERE merchant_id = $1 AND charge_id = $2 AND id = $3', [merchant, id, refundId],
    )).rows[0];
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
}

export async function reconcileRefundOne(db: Pool, providers: Providers) {
  const { sandbox, mercado_pago: mercado } = providers;
  if (!sandbox.refund && !mercado?.reconcileRefund) return false;
  const { rows: [job] } = await db.query<Refund & { merchant_id: string; payment_id: string; provider: Charge['provider'] }>(`
    WITH due AS (
      SELECT r.id, r.merchant_id, c.provider, COALESCE(c.provider_id, c.id::text) AS payment_id
      FROM refunds r JOIN charges c ON c.merchant_id = r.merchant_id AND c.id = r.charge_id
      WHERE r.status = 'pending' AND r.next_reconcile_at <= now()
        AND (($1::boolean AND c.provider = 'sandbox')
          OR ($2::boolean AND c.provider = 'mercado_pago' AND c.provider_id IS NOT NULL))
      ORDER BY r.next_reconcile_at, r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE refunds r SET next_reconcile_at = now() + interval '1 minute'
    FROM due WHERE r.merchant_id = due.merchant_id AND r.id = due.id RETURNING r.*, due.payment_id, due.provider`,
  [Boolean(sandbox.refund), Boolean(mercado?.reconcileRefund)]);
  if (!job) return false;

  let result;
  try {
    result = job.provider === 'sandbox'
      ? await sandbox.refund?.(job.payment_id, job.amount_cents, job.id)
      : await mercado?.reconcileRefund?.(job.payment_id, job.amount_cents, job.id, job.provider_id);
  } catch {
    return true;
  }
  if (result) await applyRefundResult(db, job.merchant_id, job.charge_id, job.id, result);
  return true;
}
