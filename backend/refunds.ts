import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { recordEvent } from './charge-events.ts';
import { publicCharge, type Charge, type Providers } from './charges.ts';
import { transaction } from './db.ts';
import { refundBlockedByDispute } from './disputes.ts';
import type { RefundResult } from './providers.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

export const refundReasons = ['duplicate', 'requested_by_customer', 'service_issue', 'other'] as const;
type Reason = typeof refundReasons[number];
type Refund = {
  id: string; charge_id: string; amount_cents: number; requested_cents: number | null;
  status: 'pending' | 'approved' | 'failed' | 'awaiting_approval' | 'rejected';
  created_at: Date; provider_id: string | null; reason: Reason | null;
  requested_by: string | null; decided_by: string | null;
};

export function publicRefund({ id, charge_id, amount_cents, status, created_at, reason }: Refund) {
  return { id, charge_id, amount_cents, currency: 'BRL', status, created_at, ...(reason ? { reason } : {}) };
}

export async function refundCharge(db: Pool, providers: Providers, merchant: string, id: string, key: string, requested: number | null,
  actor: Actor, reason: Reason | null, authorize: (client: PoolClient) => Promise<void>) {
  const { refund, charge, error } = await transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`refund:${merchant}:${key}`]);
    const { rows: [charge] } = await client.query<Charge>(
      "SELECT * FROM charges WHERE merchant_id = $1 AND id = $2 AND kind = 'charge' FOR UPDATE", [merchant, id],
    );
    if (!charge) return { error: 'missing' as const };
    const { rows: [existing] } = await client.query<Refund>('SELECT * FROM refunds WHERE merchant_id = $1 AND idempotency_key = $2', [merchant, key]);
    if (existing) return existing.charge_id === id && existing.requested_cents === requested && existing.reason === reason
      ? { refund: existing } : { error: 'conflict' as const };
    if (charge.status !== 'approved' && charge.status !== 'partially_refunded') return { error: 'balance' as const };
    if (await refundBlockedByDispute(client, merchant, id)) return { error: 'balance' as const };
    const { rows: [reserved] } = await client.query<{ cents: number }>(`
      SELECT COALESCE(sum(amount_cents), 0)::int AS cents FROM refunds
      WHERE merchant_id = $1 AND charge_id = $2 AND status IN ('awaiting_approval','pending','approved')`, [merchant, id]);
    const remaining = charge.amount_cents - reserved.cents;
    const amount = requested ?? remaining;
    if (amount > remaining || amount < 1) return { error: 'balance' as const };
    if (!providers[charge.provider]?.refund || (charge.provider !== 'sandbox' && !charge.provider_id)) return { error: 'unavailable' as const };
    const { rows: [policy] } = await client.query<{ refund_approval_threshold_cents: number | null }>(
      'SELECT refund_approval_threshold_cents FROM merchants WHERE id = $1 FOR SHARE', [merchant]);
    const needsApproval = policy.refund_approval_threshold_cents !== null && amount > policy.refund_approval_threshold_cents;
    const { rows: [refund] } = await client.query<Refund>(`
      INSERT INTO refunds (id, merchant_id, charge_id, idempotency_key, requested_cents, amount_cents, status, reason, requested_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [randomUUID(), merchant, id, key, requested, amount, needsApproval ? 'awaiting_approval' : 'pending', reason, actor.id]);
    await audit(client, merchant, actor, 'refund.requested', refund.id);
    if (needsApproval) await recordEvent(client, merchant, id, 'refund.awaiting_approval', publicRefund(refund));
    return { refund, charge };
  });
  if (!refund || !charge) return { refund, error, created: false };
  if (refund.status === 'awaiting_approval') return { refund, created: true };
  return { refund: await submitRefund(db, providers, merchant, charge, refund), created: true };
}

async function submitRefund(db: Pool, providers: Providers, merchant: string, charge: Charge, refund: Refund) {
  let result;
  try {
    result = await providers[charge.provider]!.refund!(charge.provider_id ?? charge.id, refund.amount_cents, refund.id);
  } catch {
    return refund;
  }
  return applyRefundResult(db, merchant, charge.id, refund.id, result);
}

export async function decideRefund(db: Pool, providers: Providers, merchant: string, chargeId: string, id: string,
  decision: 'approve' | 'reject', actor: Actor, authorize: (client: PoolClient) => Promise<void>) {
  const { refund, charge, error } = await transaction(db, async (client) => {
    await authorize(client);
    const args = [merchant, chargeId, id];
    const { rows: [charge] } = await client.query<Charge>('SELECT * FROM charges WHERE merchant_id = $1 AND id = $2 FOR UPDATE', args.slice(0, 2));
    const { rows: [prior] } = await client.query<Refund>(
      'SELECT * FROM refunds WHERE merchant_id = $1 AND charge_id = $2 AND id = $3 FOR UPDATE', args);
    if (!charge || !prior) return { error: 'missing' as const };
    if (prior.requested_by === actor.id) return { error: 'self' as const };
    if (prior.status !== 'awaiting_approval') {
      return prior.decided_by && ((decision === 'reject') === (prior.status === 'rejected'))
        ? { refund: prior } : { error: 'conflict' as const };
    }
    if (decision === 'approve' && (!providers[charge.provider]?.refund || await refundBlockedByDispute(client, merchant, chargeId))) {
      return { error: 'unavailable' as const };
    }
    const { rows: [updated] } = await client.query<Refund>(`UPDATE refunds SET status = $4, decided_by = $5,
      next_reconcile_at = now() + interval '1 minute' WHERE merchant_id = $1 AND charge_id = $2 AND id = $3 RETURNING *`,
    [...args, decision === 'approve' ? 'pending' : 'rejected', actor.id]);
    const action = decision === 'approve' ? 'refund.approval_granted' : 'refund.rejected';
    await audit(client, merchant, actor, action, id);
    await recordEvent(client, merchant, chargeId, action, publicRefund(updated));
    return { refund: updated, charge: decision === 'approve' ? charge : undefined };
  });
  return { error, refund: refund && charge ? await submitRefund(db, providers, merchant, charge, refund) : refund };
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
  const provider = providers.mercado_pago;
  if (!provider?.reconcileRefund) return false;
  const { rows: [job] } = await db.query<Refund & { merchant_id: string; payment_id: string }>(`
    WITH due AS (
      SELECT r.id, r.merchant_id, c.provider_id AS payment_id
      FROM refunds r JOIN charges c ON c.merchant_id = r.merchant_id AND c.id = r.charge_id
      WHERE r.status = 'pending' AND r.next_reconcile_at <= now() AND c.provider = 'mercado_pago' AND c.provider_id IS NOT NULL
      ORDER BY r.next_reconcile_at, r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE refunds r SET next_reconcile_at = now() + interval '1 minute'
    FROM due WHERE r.merchant_id = due.merchant_id AND r.id = due.id RETURNING r.*, due.payment_id`);
  if (!job) return false;

  let result;
  try {
    result = await provider.reconcileRefund(job.payment_id, job.amount_cents, job.id, job.provider_id);
  } catch {
    return true;
  }
  await applyRefundResult(db, job.merchant_id, job.charge_id, job.id, result);
  return true;
}
