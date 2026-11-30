import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createSandboxBillingCharge, publicCharge } from './charges.ts';
import { transaction } from './db.ts';
import { queueEvent } from './webhooks.ts';

type Subscription = {
  id: string; plan_id: string; customer_id: string; status: 'active' | 'past_due' | 'canceled';
  cancel_at_period_end: boolean; next_bill_at: Date | null; created_at: Date; current_charge_id: string | null;
};
export const subscriptionFields = 'id, plan_id, customer_id, status, cancel_at_period_end, next_bill_at, created_at, current_charge_id';
export const planFields = 'id, name, amount_cents, interval, trial_days, created_at';

export async function createSubscription(db: Pool, merchant: string, plan: string, customer: string) {
  return transaction(db, async (client) => {
    const { rows: [subscription] } = await client.query<Subscription>(`
      INSERT INTO subscriptions (id, merchant_id, plan_id, customer_id, status, billing_anchor, next_bill_at)
      SELECT $1, p.merchant_id, p.id, c.id, 'active', due.at, due.at
      FROM plans p JOIN customers c ON c.merchant_id = p.merchant_id
      CROSS JOIN LATERAL (SELECT now() + make_interval(days => p.trial_days) AS at) due
      WHERE p.merchant_id = $2 AND p.id = $3 AND c.id = $4 RETURNING ${subscriptionFields}`, [randomUUID(), merchant, plan, customer]);
    if (subscription) await queueEvent(client, merchant, 'subscription.created', subscription, null);
    return subscription;
  });
}

export async function scheduleCancellation(db: Pool, merchant: string, id: string) {
  return transaction(db, async (client) => {
    const { rows: [subscription] } = await client.query<Subscription>(`
      UPDATE subscriptions SET cancel_at_period_end = true WHERE merchant_id = $1 AND id = $2
        AND NOT cancel_at_period_end AND status <> 'canceled' RETURNING ${subscriptionFields}`, [merchant, id]);
    if (!subscription) return (await client.query<Subscription>(
      `SELECT ${subscriptionFields} FROM subscriptions WHERE merchant_id = $1 AND id = $2`, [merchant, id])).rows[0];
    await queueEvent(client, merchant, 'subscription.cancel_scheduled', subscription, null);
    return subscription;
  });
}

export async function billSubscriptionOne(db: Pool, baseUrl: string) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<Subscription & {
      merchant_id: string; amount_cents: number; interval: 'month' | 'year'; trial_days: number; period_number: number; charge_status: string | null;
    }>(`
      SELECT s.*, p.amount_cents, p.interval, p.trial_days, c.status AS charge_status
      FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      LEFT JOIN charges c ON c.merchant_id = s.merchant_id AND c.id = s.current_charge_id
      WHERE s.next_bill_at <= now() ORDER BY s.next_bill_at, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`);
    if (!job) return false;
    if (job.cancel_at_period_end && (job.period_number > 0 || job.trial_days > 0)) {
      const { rows: [canceled] } = await client.query<Subscription>(`
        UPDATE subscriptions SET status = 'canceled', next_bill_at = NULL
        WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`, [job.merchant_id, job.id]);
      await queueEvent(client, job.merchant_id, 'subscription.canceled', canceled, null);
      return true;
    }
    const charge = await createSandboxBillingCharge(client, baseUrl, job.merchant_id, job.customer_id, job.amount_cents);
    await client.query(`INSERT INTO subscription_periods (merchant_id, subscription_id, period_number, period_start, charge_id)
      VALUES ($1, $2, $3, $4, $5)`, [job.merchant_id, job.id, job.period_number, job.next_bill_at, charge.id]);
    const missed = job.current_charge_id && !['approved', 'partially_refunded', 'refunded'].includes(job.charge_status ?? '');
    const { rows: [billed] } = await client.query<Subscription>(`
      UPDATE subscriptions SET current_charge_id = $3, period_number = period_number + 1, status = $4,
        next_bill_at = ((billing_anchor AT TIME ZONE 'UTC') + (period_number + 1) * $5::interval) AT TIME ZONE 'UTC'
      WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`,
    [job.merchant_id, job.id, charge.id, missed ? 'past_due' : job.status, job.interval === 'month' ? '1 month' : '1 year']);
    if (job.status !== billed.status) await queueEvent(client, job.merchant_id, 'subscription.past_due', billed, null);
    await queueEvent(client, job.merchant_id, 'subscription.billed', { ...billed, charge: publicCharge(charge) }, null);
    return true;
  });
}
