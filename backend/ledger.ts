import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Currency } from './catalog.ts';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Payout = { id: string; amount_cents: number; created_at: Date; currency: Currency };

export const brlCentsPerUnit: Record<Currency, number> = { BRL: 100, USD: 500, EUR: 550 };
export const settlementAmount = (brl: number, currency: Currency) =>
  Math.round(brl * 100 / brlCentsPerUnit[currency]);

export function readSettlement(db: Pool | PoolClient, merchant: string) {
  return db.query<{ currency: Currency; locked: boolean }>(`
    SELECT settlement_currency AS currency,
      EXISTS (SELECT 1 FROM balance_entries WHERE merchant_id = $1)
      OR EXISTS (SELECT 1 FROM checkout_sessions WHERE merchant_id = $1) AS locked
    FROM merchants WHERE id = $1`, [merchant]).then(({ rows }) => rows[0]);
}

export function saveSettlement(db: Pool, merchant: string, currency: Currency, actor: Actor) {
  return transaction(db, async (client) => {
    if (!(await client.query(`SELECT 1 FROM merchant_members
      WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE`, [merchant, actor.id])).rowCount) return;
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const current = await readSettlement(client, merchant);
    if (current.currency === currency) return current;
    if (current.locked) return { error: 'locked' as const };
    await client.query('UPDATE merchants SET settlement_currency = $2 WHERE id = $1', [merchant, currency]);
    await audit(client, merchant, actor, 'settlement.updated', merchant);
    return { ...current, currency };
  });
}

export async function configureSandboxLedger(db: Pool, fee = '0', settlement = '86400') {
  if (!/^\d{1,5}$/.test(fee) || Number(fee) > 10000) throw new Error('Invalid SANDBOX_FEE_BPS');
  if (!/^\d{1,7}$/.test(settlement) || Number(settlement) > 2592000) throw new Error('Invalid SANDBOX_SETTLEMENT_SECONDS');
  await db.query('UPDATE sandbox_ledger_settings SET fee_bps = $1, settle_seconds = $2', [fee, settlement]);
}

export async function balance(db: Pool | PoolClient, merchant: string) {
  const { rows: [row] } = await db.query<{ available_cents: string; pending_cents: string; currency: Currency }>(`
    SELECT COALESCE(sum(COALESCE(e.settlement_cents, e.amount_cents)) FILTER (WHERE available_at <= statement_timestamp()), 0)::text AS available_cents,
           COALESCE(sum(COALESCE(e.settlement_cents, e.amount_cents)) FILTER (WHERE available_at > statement_timestamp()), 0)::text AS pending_cents,
           m.settlement_currency AS currency
    FROM merchants m LEFT JOIN balance_entries e ON e.merchant_id = m.id WHERE m.id = $1 GROUP BY m.id`, [merchant]);
  return row;
}

export function statement(db: Pool, merchant: string, limit: number, offset: number) {
  return db.query(`SELECT id, kind, source_id, charge_id, currency, COALESCE(settlement_cents, amount_cents) AS amount_cents,
    counter_account, -COALESCE(settlement_cents, amount_cents) AS counter_cents, available_at, created_at
    FROM balance_entries WHERE merchant_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [merchant, limit, offset]);
}

export async function createPayout(db: Pool, merchant: string, key: string, amount: number, actor: Actor) {
  return transaction(db, async (client) => {
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const { rows: [existing] } = await client.query<Payout>(`SELECT id, amount_cents, created_at, currency
      FROM payouts WHERE merchant_id = $1 AND idempotency_key = $2`, [merchant, key]);
    if (existing) return existing.amount_cents === amount ? { payout: existing, created: false } : { error: 'conflict' as const };
    const funds = await balance(client, merchant);
    if (BigInt(funds.available_cents) < BigInt(amount)) return { error: 'balance' as const };
    return { payout: await postPayout(client, merchant, key, amount, funds.currency, actor), created: true };
  });
}

async function postPayout(client: PoolClient, merchant: string, key: string, amount: number, currency: Currency, actor: Actor) {
  const { rows: [payout] } = await client.query<Payout>(`
      INSERT INTO payouts (id, merchant_id, amount_cents, idempotency_key, currency) VALUES ($1, $2, $3, $4, $5)
      RETURNING id, amount_cents, created_at, currency`, [randomUUID(), merchant, amount, key, currency]);
  await client.query(`INSERT INTO balance_entries (merchant_id, kind, source_id, amount_cents, counter_account, available_at)
      VALUES ($1, 'payout', $2, -$3::integer, 'sandbox_payout', statement_timestamp())`,
  [merchant, payout.id, Math.round(amount * brlCentsPerUnit[currency] / 100)]);
  await audit(client, merchant, actor, 'payout.created', payout.id);
  await queueEvent(client, merchant, 'payout.created', payout, null);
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
    const funds = await balance(client, merchant);
    const available = BigInt(funds.available_cents);
    if (available <= 0n) return;
    const amount = Number(available > 100_000_000n ? 100_000_000n : available);
    return postPayout(client, merchant, day.key, amount, funds.currency, { kind: 'system', id: merchant, ip: null });
  });
}
