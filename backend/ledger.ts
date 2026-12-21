import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { cursorTimestamp, type CursorRow, type ListPosition } from './list-cursor.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Payout = { id: string; amount_cents: number; created_at: Date };

export async function configureSandboxLedger(db: Pool, fee = '0', settlement = '86400') {
  if (!/^\d{1,5}$/.test(fee) || Number(fee) > 10000) throw new Error('Invalid SANDBOX_FEE_BPS');
  if (!/^\d{1,7}$/.test(settlement) || Number(settlement) > 2592000) throw new Error('Invalid SANDBOX_SETTLEMENT_SECONDS');
  await db.query('UPDATE sandbox_ledger_settings SET fee_bps = $1, settle_seconds = $2', [fee, settlement]);
}

export async function balance(db: Pool | PoolClient, merchant: string) {
  const { rows: [row] } = await db.query<{ available_cents: string; pending_cents: string }>(`
    SELECT COALESCE(sum(amount_cents) FILTER (WHERE available_at <= statement_timestamp()), 0)::text AS available_cents,
           COALESCE(sum(amount_cents) FILTER (WHERE available_at > statement_timestamp()), 0)::text AS pending_cents
    FROM balance_entries WHERE merchant_id = $1`, [merchant]);
  return { ...row, currency: 'BRL' as const };
}

export function statement(db: Pool, merchant: string, limit: number, start: number | ListPosition) {
  const byOffset = typeof start === 'number';
  return db.query<CursorRow & { kind: string; source_id: string; charge_id: string | null; amount_cents: number;
    counter_account: string; counter_cents: number; available_at: Date; created_at: Date }>(`
    SELECT page.*, ${cursorTimestamp('created_at')} AS cursor_timestamp FROM (
      SELECT id, kind, source_id, charge_id, amount_cents, counter_account, counter_cents, available_at, created_at
      FROM balance_entries WHERE merchant_id = $1
      ${byOffset ? '' : 'AND (created_at, id) < ($3::timestamptz, $4::bigint)'}
      ORDER BY created_at DESC, id DESC LIMIT $2 ${byOffset ? 'OFFSET $3' : ''}
    ) page ORDER BY created_at DESC, id DESC`,
  [merchant, limit, ...(byOffset ? [start] : [start.timestamp, start.id])]);
}

export async function createPayout(db: Pool, merchant: string, key: string, amount: number, actor: Actor) {
  return transaction(db, async (client) => {
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const { rows: [existing] } = await client.query<Payout>(`SELECT id, amount_cents, created_at
      FROM payouts WHERE merchant_id = $1 AND idempotency_key = $2`, [merchant, key]);
    if (existing) return existing.amount_cents === amount ? { payout: existing, created: false } : { error: 'conflict' as const };
    if (BigInt((await balance(client, merchant)).available_cents) < BigInt(amount)) return { error: 'balance' as const };
    return { payout: await postPayout(client, merchant, key, amount, actor), created: true };
  });
}

async function postPayout(client: PoolClient, merchant: string, key: string, amount: number, actor: Actor) {
  const { rows: [payout] } = await client.query<Payout>(`
      INSERT INTO payouts (id, merchant_id, amount_cents, idempotency_key) VALUES ($1, $2, $3, $4)
      RETURNING id, amount_cents, created_at`, [randomUUID(), merchant, amount, key]);
  await client.query(`INSERT INTO balance_entries (merchant_id, kind, source_id, amount_cents, counter_account, available_at)
      VALUES ($1, 'payout', $2, -$3::integer, 'sandbox_payout', statement_timestamp())`, [merchant, payout.id, amount]);
  await audit(client, merchant, actor, 'payout.created', payout.id);
  await queueEvent(client, merchant, 'payout.created', { ...payout, currency: 'BRL' }, null);
  return payout;
}

export function scheduledPayoutMerchants(setting = '') {
  const ids = [...new Set(setting.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean))];
  if (ids.some((id) => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) {
    throw new Error('SANDBOX_DAILY_PAYOUT_MERCHANTS must contain merchant UUIDs separated by commas');
  }
  return ids;
}

export function runScheduledPayout(db: Pool, merchant: string) {
  return transaction(db, async (client) => {
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const { rows: [day] } = await client.query<{ key: string }>(`SELECT
      'daily-payout/' || (statement_timestamp() AT TIME ZONE 'UTC')::date::text AS key
      FROM merchants WHERE id = $1`, [merchant]);
    if (!day || (await client.query('SELECT 1 FROM payouts WHERE merchant_id = $1 AND idempotency_key = $2', [merchant, day.key])).rowCount) return;
    const available = BigInt((await balance(client, merchant)).available_cents);
    if (available <= 0n) return;
    const amount = Number(available > 100_000_000n ? 100_000_000n : available);
    return postPayout(client, merchant, day.key, amount, { kind: 'system', id: merchant, ip: null });
  });
}
