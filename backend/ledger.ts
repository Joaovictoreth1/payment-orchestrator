import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Currency } from './catalog.ts';
import { transaction } from './db.ts';
import { payoutLimitRemaining } from './onboarding.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Payout = { id: string; amount_cents: number; created_at: Date; currency: Currency; bank_account_id: string | null };
export const bankFixtures = ['checking', 'savings'] as const;
export const payoutCadences = ['manual', 'daily', 'weekly'] as const;
type BankFixture = typeof bankFixtures[number];
type BankAccount = { id: string; fixture: BankFixture; created_at: Date };
type ScheduleInput = {
  bank_account_id: string | null; cadence: typeof payoutCadences[number]; minimum_balance_cents: number;
};
type Schedule = ScheduleInput & { next_at: Date | null };
const scheduleFields = 'bank_account_id, cadence, minimum_balance_cents, next_at';
const scheduleDefault: Schedule = { bank_account_id: null, cadence: 'manual', minimum_balance_cents: 0, next_at: null };
const nextBoundary = `CASE $3 WHEN 'daily' THEN (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC'
  WHEN 'weekly' THEN (date_trunc('week', now() AT TIME ZONE 'UTC') + interval '1 week') AT TIME ZONE 'UTC' END`;

async function lockPayoutOwner(client: PoolClient, merchant: string, actor: Actor) {
  return actor.kind === 'user' && Boolean((await client.query(`SELECT 1 FROM merchant_members
    WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE`, [merchant, actor.id])).rowCount);
}

export async function listBankAccounts(db: Pool, merchant: string) {
  const { rows } = await db.query<BankAccount>(`SELECT id, fixture, created_at FROM sandbox_bank_accounts
    WHERE merchant_id = $1 ORDER BY fixture`, [merchant]);
  return rows;
}

export function createBankAccount(db: Pool, merchant: string, fixture: BankFixture, actor: Actor) {
  return transaction(db, async (client) => {
    if (!await lockPayoutOwner(client, merchant, actor)) return;
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const { rows: [existing] } = await client.query<BankAccount>(`SELECT id, fixture, created_at FROM sandbox_bank_accounts
      WHERE merchant_id = $1 AND fixture = $2`, [merchant, fixture]);
    if (existing) return { item: existing, created: false };
    const { rows: [item] } = await client.query<BankAccount>(`INSERT INTO sandbox_bank_accounts (merchant_id, id, fixture)
      VALUES ($1, $2, $3) RETURNING id, fixture, created_at`, [merchant, randomUUID(), fixture]);
    await audit(client, merchant, actor, 'bank_account.created', item.id);
    return { item, created: true };
  });
}

async function configuredSchedule(db: Pool | PoolClient, merchant: string) {
  const { rows: [schedule] } = await db.query<Schedule>(
    `SELECT ${scheduleFields} FROM sandbox_payout_schedules WHERE merchant_id = $1`, [merchant]);
  return schedule;
}

export async function readPayoutSchedule(db: Pool, merchant: string) {
  return await configuredSchedule(db, merchant) ?? scheduleDefault;
}

export function savePayoutSchedule(db: Pool, merchant: string, input: ScheduleInput, actor: Actor) {
  return transaction(db, async (client) => {
    if (!await lockPayoutOwner(client, merchant, actor)) return;
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const account = input.bank_account_id;
    if (account && !(await client.query('SELECT 1 FROM sandbox_bank_accounts WHERE merchant_id = $1 AND id = $2',
      [merchant, account])).rowCount) return { error: 'missing' as const };
    const previous = await configuredSchedule(client, merchant);
    if (previous?.bank_account_id === account && previous.cadence === input.cadence
      && previous.minimum_balance_cents === input.minimum_balance_cents) return { item: previous };
    const { rows: [item] } = await client.query<Schedule>(`INSERT INTO sandbox_payout_schedules
      (merchant_id, bank_account_id, cadence, minimum_balance_cents, next_at)
      VALUES ($1, $2, $3, $4, ${nextBoundary})
      ON CONFLICT (merchant_id) DO UPDATE SET bank_account_id = excluded.bank_account_id, cadence = excluded.cadence,
        minimum_balance_cents = excluded.minimum_balance_cents,
        next_at = CASE WHEN sandbox_payout_schedules.cadence = excluded.cadence
          THEN sandbox_payout_schedules.next_at ELSE excluded.next_at END
      RETURNING ${scheduleFields}`, [merchant, account, input.cadence, input.minimum_balance_cents]);
    await audit(client, merchant, actor, 'payout.schedule_updated', merchant);
    return { item };
  });
}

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
    const { rows: [existing] } = await client.query<Payout>(`SELECT id, amount_cents, created_at, currency, bank_account_id
      FROM payouts WHERE merchant_id = $1 AND idempotency_key = $2`, [merchant, key]);
    if (existing) return existing.amount_cents === amount ? { payout: existing, created: false } : { error: 'conflict' as const };
    if (BigInt(amount) > await payoutLimitRemaining(client, merchant)) return { error: 'limit' as const };
    const funds = await balance(client, merchant);
    const schedule = await configuredSchedule(client, merchant);
    if (BigInt(funds.available_cents) - BigInt(schedule?.minimum_balance_cents ?? 0) < BigInt(amount)) return { error: 'balance' as const };
    return { payout: await postPayout(client, merchant, key, amount, funds.currency, actor, schedule?.bank_account_id), created: true };
  });
}

async function postPayout(client: PoolClient, merchant: string, key: string, amount: number, currency: Currency, actor: Actor,
  account: string | null = null) {
  const { rows: [payout] } = await client.query<Payout>(`
      INSERT INTO payouts (id, merchant_id, amount_cents, idempotency_key, currency, bank_account_id) VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id, amount_cents, created_at, currency, bank_account_id`, [randomUUID(), merchant, amount, key, currency, account]);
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
    if (await configuredSchedule(client, merchant)) return;
    const { rows: [day] } = await client.query<{ key: string }>(`SELECT
      'daily-payout/' || (statement_timestamp() AT TIME ZONE 'UTC')::date::text AS key
      FROM merchants WHERE id = $1`, [merchant]);
    if (!day || (await client.query('SELECT 1 FROM payouts WHERE merchant_id = $1 AND idempotency_key = $2', [merchant, day.key])).rowCount) return;
    const funds = await balance(client, merchant);
    const limit = await payoutLimitRemaining(client, merchant);
    const fundsAvailable = BigInt(funds.available_cents);
    const available = fundsAvailable < limit ? fundsAvailable : limit;
    if (available <= 0n) return;
    const amount = Number(available > 100_000_000n ? 100_000_000n : available);
    return postPayout(client, merchant, day.key, amount, funds.currency, { kind: 'system', id: merchant, ip: null });
  });
}

export function runConfiguredPayout(db: Pool) {
  return transaction(db, async (client) => {
    const { rows: [due] } = await client.query<{ merchant_id: string }>(`SELECT merchant_id FROM sandbox_payout_schedules
      WHERE next_at <= now() ORDER BY next_at, merchant_id LIMIT 1`);
    if (!due) return false;
    const merchant = due.merchant_id;
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const { rows: [schedule] } = await client.query<Schedule & { slot: string }>(`SELECT ${scheduleFields},
      floor(extract(epoch FROM next_at))::bigint::text AS slot
      FROM sandbox_payout_schedules WHERE merchant_id = $1 AND next_at <= now()`, [merchant]);
    if (!schedule) return false;
    await client.query(`UPDATE sandbox_payout_schedules SET next_at = ${nextBoundary.replace('$3', '$2')}
      WHERE merchant_id = $1`, [merchant, schedule.cadence]);
    const funds = await balance(client, merchant);
    const limit = await payoutLimitRemaining(client, merchant);
    const surplus = BigInt(funds.available_cents) - BigInt(schedule.minimum_balance_cents);
    const available = surplus < limit ? surplus : limit;
    if (available > 0n) {
      const amount = Number(available > 100_000_000n ? 100_000_000n : available);
      await postPayout(client, merchant, `scheduled-payout/${schedule.slot}`, amount, funds.currency,
        { kind: 'system', id: merchant, ip: null }, schedule.bank_account_id);
    }
    return true;
  });
}
