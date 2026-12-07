import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

const fields = 'id, subscription_id, period_number, quantity, recorded_at';
type Usage = { id: string; subscription_id: string; period_number: number; quantity: number; recorded_at: Date };
type InvoiceDetails = { quantity: number; unit_amount_cents: number; period_start: Date; period_end: Date };

export async function listUsage(db: Pool, merchant: string, subscription: string, limit: number, offset: number) {
  if (!(await db.query('SELECT 1 FROM subscriptions WHERE merchant_id = $1 AND id = $2', [merchant, subscription])).rowCount) return;
  return db.query<Usage>(`SELECT ${fields} FROM subscription_usage WHERE merchant_id = $1 AND subscription_id = $2
    ORDER BY period_number DESC, recorded_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, subscription, limit, offset]);
}

export async function periodUsage(client: PoolClient, merchant: string, subscription: string, period: number) {
  const { rows: [row] } = await client.query<{ quantity: string }>(`SELECT COALESCE(sum(quantity), 0) AS quantity
    FROM subscription_usage WHERE merchant_id = $1 AND subscription_id = $2 AND period_number = $3`, [merchant, subscription, period]);
  return Number(row.quantity);
}

export function recordUsage(db: Pool, merchant: string, subscription: string, key: string, quantity: number, actor: Actor,
  authorize: (client: PoolClient) => Promise<void>) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows: [job] } = await client.query<{ billing_mode: string; amount_cents: number; period_number: number }>(`
      SELECT p.billing_mode, p.amount_cents, s.period_number FROM subscriptions s
      JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      WHERE s.merchant_id = $1 AND s.id = $2 FOR UPDATE OF s`, [merchant, subscription]);
    if (!job) return { error: 'missing' as const };
    const { rows: [prior] } = await client.query<Usage>(`SELECT ${fields} FROM subscription_usage
      WHERE merchant_id = $1 AND subscription_id = $2 AND request_key = $3`, [merchant, subscription, key]);
    if (prior) return prior.quantity === quantity ? { item: prior, created: false } : { error: 'conflict' as const };
    if (job.billing_mode !== 'metered') return { error: 'fixed' as const };
    const { rows: [window] } = await client.query<{ open: boolean }>(`
      SELECT status <> 'canceled' AND paused_at IS NULL AND sandbox_billing_now($1) >= billing_anchor AND sandbox_billing_now($1) < next_bill_at AS open
      FROM subscriptions WHERE merchant_id = $1 AND id = $2`, [merchant, subscription]);
    if (!window.open) return { error: 'closed' as const };
    const used = await periodUsage(client, merchant, subscription, job.period_number);
    if ((used + quantity) * job.amount_cents > 100_000_000) return { error: 'limit' as const };
    const { rows: [item] } = await client.query<Usage>(`
      INSERT INTO subscription_usage (id, merchant_id, subscription_id, period_number, quantity, request_key)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${fields}`, [randomUUID(), merchant, subscription, job.period_number, quantity, key]);
    await audit(client, merchant, actor, 'subscription.usage_recorded', item.id);
    return { item, created: true };
  });
}

export async function saveMeteredInvoice(client: PoolClient, merchant: string, charge: string, details: InvoiceDetails) {
  await client.query(`INSERT INTO metered_invoice_details
    (merchant_id, charge_id, quantity, unit_amount_cents, period_start, period_end) VALUES ($1,$2,$3,$4,$5,$6)`,
  [merchant, charge, details.quantity, details.unit_amount_cents, details.period_start, details.period_end]);
  await client.query(`INSERT INTO hosted_invoices (merchant_id, charge_id, due_at)
    VALUES ($1,$2,sandbox_billing_now($1) + interval '168 hours')`, [merchant, charge]);
}

export async function copyMeteredInvoice(client: PoolClient, merchant: string, prior: string, replacement: string) {
  const { rows: [details] } = await client.query<InvoiceDetails>(`SELECT quantity, unit_amount_cents, period_start, period_end
    FROM metered_invoice_details WHERE merchant_id = $1 AND charge_id = $2`, [merchant, prior]);
  if (details) await saveMeteredInvoice(client, merchant, replacement, details);
}
