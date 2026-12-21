import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { recordEvent } from './charge-events.ts';
import type { Charge } from './charges.ts';
import { transaction } from './db.ts';
import { cursorTimestamp, type CursorRow, type ListPosition } from './list-cursor.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

const fields = 'id, charge_id, amount_cents, status, evidence, evidence_at, evidence_due_at, created_at, resolved_at';
type Dispute = {
  id: string; charge_id: string; amount_cents: number; status: 'open' | 'won' | 'lost';
  evidence: string | null; evidence_at: Date | null; evidence_due_at: Date; created_at: Date; resolved_at: Date | null;
};

export function listDisputes(db: Pool, merchant: string, limit: number, start: number | ListPosition) {
  const byOffset = typeof start === 'number';
  return db.query<Dispute & CursorRow>(`
    SELECT page.*, ${cursorTimestamp('created_at')} AS cursor_timestamp FROM (
      SELECT ${fields} FROM disputes WHERE merchant_id = $1
      ${byOffset ? '' : 'AND (created_at, id) < ($3::timestamptz, $4::uuid)'}
      ORDER BY created_at DESC, id DESC LIMIT $2 ${byOffset ? 'OFFSET $3' : ''}
    ) page ORDER BY created_at DESC, id DESC`,
  [merchant, limit, ...(byOffset ? [start] : [start.timestamp, start.id])]);
}

export async function refundBlockedByDispute(client: PoolClient, merchant: string, id: string) {
  return (await client.query("SELECT 1 FROM disputes WHERE merchant_id = $1 AND charge_id = $2 AND status IN ('open','lost')", [merchant, id])).rowCount !== 0;
}

async function publish(client: PoolClient, merchant: string, actor: Actor, dispute: Dispute, event: string) {
  const data = { id: dispute.id, charge_id: dispute.charge_id, status: dispute.status, amount_cents: dispute.amount_cents };
  await recordEvent(client, merchant, dispute.charge_id, event, data);
  await audit(client, merchant, actor, event, dispute.id);
  await queueEvent(client, merchant, event, data, dispute.charge_id);
}

async function postDispute(client: PoolClient, merchant: string, dispute: Dispute, release: boolean) {
  await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
  await client.query(`INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at)
    SELECT merchant_id, $2, $3, charge_id, $4, 'sandbox_disputes', available_at
    FROM balance_entries WHERE merchant_id = $1 AND kind = 'capture' AND source_id = $5`,
  [merchant, release ? 'dispute_reversal' : 'dispute', dispute.id, release ? dispute.amount_cents : -dispute.amount_cents, dispute.charge_id]);
}

export async function openDispute(db: Pool, merchant: string, chargeId: string, actor: Actor) {
  return transaction(db, async (client) => {
    const { rows: [charge] } = await client.query<Charge>(
      'SELECT * FROM charges WHERE merchant_id = $1 AND id = $2 FOR UPDATE', [merchant, chargeId]);
    if (!charge) return { error: 'missing' as const };
    const { rows: [existing] } = await client.query<Dispute>(`SELECT ${fields} FROM disputes WHERE merchant_id = $1 AND charge_id = $2`, [merchant, chargeId]);
    if (existing) return { dispute: existing, created: false };
    if (charge.kind !== 'charge' || charge.provider !== 'sandbox' || !['approved', 'partially_refunded'].includes(charge.status)
      || charge.amount_cents <= charge.refunded_cents) {
      return { error: 'ineligible' as const };
    }
    if ((await client.query("SELECT 1 FROM refunds WHERE merchant_id = $1 AND charge_id = $2 AND status = 'pending'", [merchant, chargeId])).rowCount) {
      return { error: 'ineligible' as const };
    }
    const { rows: [dispute] } = await client.query<Dispute>(`INSERT INTO disputes (id, merchant_id, charge_id, amount_cents, evidence_due_at)
      VALUES ($1, $2, $3, $4, clock_timestamp() + interval '7 days') RETURNING ${fields}`,
    [randomUUID(), merchant, chargeId, charge.amount_cents - charge.refunded_cents]);
    await postDispute(client, merchant, dispute, false);
    await publish(client, merchant, actor, dispute, 'dispute.opened');
    return { dispute, created: true };
  });
}

export async function updateDispute(db: Pool, merchant: string, id: string, actor: Actor, action: { evidence: string } | { outcome: 'won' | 'lost' }) {
  return transaction(db, async (client) => {
    const { rows: [current] } = await client.query<Dispute>(`SELECT ${fields} FROM disputes WHERE merchant_id = $1 AND id = $2 FOR UPDATE`, [merchant, id]);
    if (!current) return { error: 'missing' as const };
    if (current.status !== 'open') return { error: 'closed' as const };
    if ('evidence' in action) {
      const { rows: [dispute] } = await client.query<Dispute>(`UPDATE disputes SET evidence = $3, evidence_at = clock_timestamp()
        WHERE merchant_id = $1 AND id = $2 AND evidence_due_at > clock_timestamp() RETURNING ${fields}`, [merchant, id, action.evidence]);
      if (!dispute) return { error: 'deadline' as const };
      await publish(client, merchant, actor, dispute, 'dispute.evidence_submitted');
      return { dispute };
    }
    const { rows: [dispute] } = await client.query<Dispute>(`UPDATE disputes SET status = $3, resolved_at = clock_timestamp()
      WHERE merchant_id = $1 AND id = $2 RETURNING ${fields}`, [merchant, id, action.outcome]);
    if (action.outcome === 'won') await postDispute(client, merchant, dispute, true);
    await publish(client, merchant, actor, dispute, `dispute.${action.outcome}`);
    return { dispute };
  });
}
