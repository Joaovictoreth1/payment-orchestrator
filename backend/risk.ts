import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { isMailbox } from './email.ts';
import { audit, type Actor } from './teams.ts';

type Dimension = 'email' | 'ip' | 'customer';
type Action = 'block' | 'review';
type Rule = { action: Action } & (
  | { kind: 'amount'; min_cents: number }
  | { kind: 'domain'; domain: string }
  | { kind: 'velocity'; dimension: Dimension; max_attempts: number; window_seconds: number });

const within = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

export function validateRiskRules(raw: unknown): Rule[] | undefined {
  if (!Array.isArray(raw) || raw.length > 30) return;
  const rules: Rule[] = [];
  for (const value of raw as unknown[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const item = value as Record<string, unknown>;
    const { kind, action, min_cents, dimension, max_attempts, window_seconds } = item;
    if (action !== 'block' && action !== 'review') return;
    const exact = (...fields: string[]) => Object.keys(item).length === fields.length + 2
      && Object.keys(item).every((field) => ['action', 'kind', ...fields].includes(field));
    if (kind === 'amount' && exact('min_cents') && within(min_cents, 1, 100_000_000)) rules.push({ kind, action, min_cents });
    else if (kind === 'domain' && exact('domain') && typeof item.domain === 'string') {
      const domain = item.domain.trim().toLowerCase();
      if (!isMailbox('risk@' + domain)) return;
      rules.push({ kind, action, domain });
    } else if (kind === 'velocity' && exact('dimension', 'max_attempts', 'window_seconds')
      && (dimension === 'email' || dimension === 'ip' || dimension === 'customer') && within(max_attempts, 1, 10_000)
      && within(window_seconds, 1, 86_400)) rules.push({ kind, action, dimension, max_attempts, window_seconds });
    else return;
  }
  return rules;
}

export async function riskRules(db: Pool | PoolClient, merchant: string) {
  return (await db.query<{ rules: Rule[] }>('SELECT rules FROM merchant_risk_rules WHERE merchant_id = $1', [merchant])).rows[0]?.rules ?? [];
}

async function lockRisk(client: PoolClient, merchant: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('risk:' || $1, 0))", [merchant]);
}

export async function saveRiskRules(db: Pool, merchant: string, actor: Actor, rules: Rule[]) {
  return transaction(db, async (client) => {
    if (!await riskOperator(client, merchant, actor)) return false;
    await lockRisk(client, merchant);
    await client.query(`INSERT INTO merchant_risk_rules VALUES ($1, $2)
      ON CONFLICT (merchant_id) DO UPDATE SET rules = excluded.rules`, [merchant, JSON.stringify(rules)]);
    await audit(client, merchant, actor, 'risk.rules_updated', merchant);
    return true;
  });
}

export async function riskOperator(client: PoolClient, merchant: string, actor: Actor) {
  return actor.kind === 'user' && !!(await client.query(`SELECT 1 FROM merchant_members
    WHERE merchant_id = $1 AND user_id = $2 AND role IN ('owner','admin') FOR SHARE`, [merchant, actor.id])).rowCount;
}

export async function evaluateRisk(client: PoolClient, merchant: string, key: Buffer,
  input: { amount: number; email: string | null; ip: string | null; customer: string | undefined }) {
  await lockRisk(client, merchant);
  const signals = new Map<Dimension, string>();
  for (const dimension of ['email', 'ip', 'customer'] as const) {
    if (input[dimension]) signals.set(dimension, createHmac('sha256', key).update(JSON.stringify([merchant, dimension, input[dimension]])).digest('hex'));
  }
  const { rows: [{ now }] } = await client.query<{ now: Date }>('SELECT statement_timestamp() AS now');
  const rules = await riskRules(client, merchant);
  let decision: Action | undefined;
  for (const rule of rules) {
    let hit = false;
    if (rule.kind === 'amount') hit = input.amount >= rule.min_cents;
    if (rule.kind === 'domain') hit = input.email?.split('@').at(-1) === rule.domain;
    if (rule.kind === 'velocity' && signals.has(rule.dimension)) {
      const { rows: [result] } = await client.query<{ hit: boolean }>(`SELECT count(*) >= $5 AS hit FROM (
        SELECT 1 FROM charge_risk_signals WHERE merchant_id = $1 AND dimension = $2 AND signal_hash = $3
          AND created_at > $4 LIMIT $5::integer) AS attempts`,
      [merchant, rule.dimension, signals.get(rule.dimension), new Date(now.getTime() - rule.window_seconds * 1000), rule.max_attempts]);
      hit = result.hit;
    }
    if (hit && rule.action === 'block') { decision = 'block'; break; }
    if (hit) decision = 'review';
  }
  return { decision, signals, now };
}

export async function recordRiskSignals(client: PoolClient, merchant: string, charge: string, result: Awaited<ReturnType<typeof evaluateRisk>>) {
  for (const [dimension, signal] of result.signals) {
    await client.query('INSERT INTO charge_risk_signals VALUES ($1, $2, $3, $4, $5)', [merchant, charge, dimension, signal, result.now]);
  }
}
