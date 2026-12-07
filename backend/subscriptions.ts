import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createSandboxBillingCharge, publicCharge, publishRisk, updateSubscriptionPayment, type Charge } from './charges.ts';
import { recordEvent } from './charge-events.ts';
import { discountedAmount } from './coupons.ts';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';
import { sandboxCheckoutUrl } from './providers.ts';
import { heldCancellationDue } from './subscription-calendar.ts';
import { queueEvent } from './webhooks.ts';

type Subscription = {
  id: string; plan_id: string; customer_id: string; status: 'active' | 'past_due' | 'canceled';
  cancel_at_period_end: boolean; next_bill_at: Date | null; created_at: Date; current_charge_id: string | null;
  coupon_code: string | null; dunning_at: Date | null; apply_credit: boolean;
};
export const subscriptionFields = 'id, plan_id, customer_id, status, cancel_at_period_end, next_bill_at, created_at, current_charge_id, coupon_code, dunning_at, apply_credit';
export const planFields = 'id, name, amount_cents, interval, trial_days, created_at';

export async function createSubscription(db: Pool, merchant: string, plan: string, customer: string, code: string | null, applyCredit = false) {
  return transaction(db, async (client) => {
    if (!(await client.query(`SELECT 1 FROM plans p JOIN customers c ON c.merchant_id = p.merchant_id
      WHERE p.merchant_id = $1 AND p.id = $2 AND c.id = $3`, [merchant, plan, customer])).rowCount) return { subscription: undefined };
    const coupon = code && (await client.query<{ kind: string; value: number; periods: number | null }>(`
      UPDATE coupons SET redeemed = redeemed + 1 WHERE merchant_id = $1 AND code = $2 AND archived_at IS NULL
        AND (expires_at IS NULL OR expires_at > now()) AND (max_redemptions IS NULL OR redeemed < max_redemptions)
      RETURNING kind, value, periods`, [merchant, code])).rows[0];
    if (code && !coupon) return { couponUnavailable: true };
    const { rows: [subscription] } = await client.query<Subscription>(`
      INSERT INTO subscriptions (id, merchant_id, plan_id, customer_id, status, billing_anchor, next_bill_at,
        coupon_code, discount_kind, discount_value, discount_periods, apply_credit)
      SELECT $1, p.merchant_id, p.id, c.id, 'active', due.at, due.at, $5, $6, $7, $8, $9
      FROM plans p JOIN customers c ON c.merchant_id = p.merchant_id
      CROSS JOIN LATERAL (SELECT now() + make_interval(days => p.trial_days) AS at) due
      WHERE p.merchant_id = $2 AND p.id = $3 AND c.id = $4 RETURNING ${subscriptionFields}`,
    [randomUUID(), merchant, plan, customer, code, coupon ? coupon.kind : null, coupon ? coupon.value : null, coupon ? coupon.periods : null, applyCredit]);
    if (subscription) await queueEvent(client, merchant, 'subscription.created', subscription, null);
    return { subscription };
  });
}

export async function scheduleCancellation(db: Pool, merchant: string, id: string, customer?: string) {
  return transaction(db, (client) => scheduleCancellationInTransaction(client, merchant, id, customer));
}

export async function scheduleCancellationInTransaction(client: PoolClient, merchant: string, id: string, customer?: string) {
    const { rows: [subscription] } = await client.query<Subscription>(`
      UPDATE subscriptions SET cancel_at_period_end = true, cancel_requested_at = clock_timestamp()
      WHERE merchant_id = $1 AND id = $2
        AND ($3::uuid IS NULL OR customer_id = $3) AND NOT cancel_at_period_end AND status <> 'canceled' RETURNING ${subscriptionFields}`, [merchant, id, customer ?? null]);
    if (!subscription) return (await client.query<Subscription>(
      `SELECT ${subscriptionFields} FROM subscriptions WHERE merchant_id = $1 AND id = $2
       AND ($3::uuid IS NULL OR customer_id = $3)`, [merchant, id, customer ?? null])).rows[0];
    await queueEvent(client, merchant, 'subscription.cancel_scheduled', subscription, null);
    return subscription;
}

async function closeOpenCharge(client: PoolClient, merchant: string, chargeId: string) {
  const { rows: [open] } = await client.query<Pick<Charge, 'status'>>(`
    SELECT status FROM charges WHERE merchant_id = $1 AND id = $2
      AND status IN ('pending','requires_review') FOR UPDATE`, [merchant, chargeId]);
  if (!open) return;
  const { rows: [closed] } = await client.query<Charge>(`
    UPDATE charges SET status = 'declined', updated_at = now()
    WHERE merchant_id = $1 AND id = $2 RETURNING *`, [merchant, chargeId]);
  if (open.status === 'requires_review') {
    await publishRisk(client, closed, { kind: 'system', id: merchant, ip: null }, 'review_declined');
  }
  await recordEvent(client, merchant, closed.id, 'declined');
  await queueEvent(client, merchant, 'charge.updated', publicCharge(closed));
}

export async function billSubscriptionOne(db: Pool, baseUrl: string, key: Buffer) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<Subscription & {
      merchant_id: string; amount_cents: number; interval: 'month' | 'year'; period_number: number; charge_status: string | null; cancel_due: boolean;
      discount_kind: string | null; discount_value: number | null; discount_periods: number | null;
    }>(`
      SELECT s.*, p.amount_cents, p.interval, c.status AS charge_status, cancellation.due AS cancel_due
      FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      LEFT JOIN charges c ON c.merchant_id = s.merchant_id AND c.id = s.current_charge_id
      CROSS JOIN LATERAL (
        SELECT s.cancel_at_period_end AND (s.period_number > 0 OR p.trial_days > 0)
          AND (s.cancel_requested_at IS NULL OR s.next_bill_at >= s.cancel_requested_at
            OR (c.status = 'requires_review' AND (${heldCancellationDue}))) AS due
      ) cancellation
      WHERE s.next_bill_at <= now()
        AND (cancellation.due OR (s.dunning_at IS NULL AND c.status IS DISTINCT FROM 'requires_review'))
      ORDER BY s.next_bill_at, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`);
    if (!job) return false;
    if (job.cancel_due) {
      if (job.current_charge_id) await closeOpenCharge(client, job.merchant_id, job.current_charge_id);
      const { rows: [canceled] } = await client.query<Subscription>(`
        UPDATE subscriptions SET status = 'canceled', canceled_at = now(), next_bill_at = NULL, dunning_at = NULL
        WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`, [job.merchant_id, job.id]);
      await queueEvent(client, job.merchant_id, 'subscription.canceled', canceled, null);
      return true;
    }
    const amount = discountedAmount(job.amount_cents, job.period_number, job.discount_kind, job.discount_value, job.discount_periods);
    const charge = await createSandboxBillingCharge(client, baseUrl, job.merchant_id, job.customer_id, amount, key, 'PIX', false, false, job.apply_credit);
    await client.query(`INSERT INTO subscription_periods (merchant_id, subscription_id, period_number, period_start, charge_id)
      VALUES ($1, $2, $3, $4, $5)`, [job.merchant_id, job.id, job.period_number, job.next_bill_at, charge.id]);
    const missed = job.current_charge_id && !['approved', 'partially_refunded', 'refunded'].includes(job.charge_status ?? '');
    const { rows: [billed] } = await client.query<Subscription>(`
      UPDATE subscriptions SET current_charge_id = $3, period_number = period_number + 1, status = $4,
        next_bill_at = ((billing_anchor AT TIME ZONE 'UTC') + (period_number + 1) * $5::interval) AT TIME ZONE 'UTC'
      WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`,
    [job.merchant_id, job.id, charge.id, charge.status === 'approved' ? 'active' : missed ? 'past_due' : job.status,
      job.interval === 'month' ? '1 month' : '1 year']);
    if (job.status !== billed.status) await queueEvent(client, job.merchant_id, `subscription.${billed.status}`, billed, null);
    if (charge.status === 'declined') await updateSubscriptionPayment(client, charge, key);
    const current = charge.status === 'declined' ? (await client.query<Subscription>(
      `SELECT ${subscriptionFields} FROM subscriptions WHERE merchant_id = $1 AND id = $2`, [job.merchant_id, job.id])).rows[0] : billed;
    await queueEvent(client, job.merchant_id, 'subscription.billed', { ...current, charge: publicCharge(charge) }, null);
    return true;
  });
}

export async function retrySubscriptionOne(db: Pool, baseUrl: string, key: Buffer) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{
      id: string; merchant_id: string; customer_id: string; current_charge_id: string; dunning_attempt: number;
      charge_status: string; amount_cents: number; email: string; apply_credit: boolean;
    }>(`
      SELECT s.id, s.merchant_id, s.customer_id, s.current_charge_id, s.dunning_attempt, c.status AS charge_status,
        c.amount_cents + c.credit_cents AS amount_cents, s.apply_credit, COALESCE(c.payer_email, customer.email) AS email
      FROM subscriptions s JOIN charges c ON c.merchant_id = s.merchant_id AND c.id = s.current_charge_id
      JOIN customers customer ON customer.merchant_id = s.merchant_id AND customer.id = s.customer_id
      WHERE s.status = 'past_due' AND s.dunning_at <= now() AND c.status <> 'requires_review'
        AND (NOT s.cancel_at_period_end OR s.next_bill_at > now() OR s.next_bill_at < s.cancel_requested_at)
      ORDER BY s.dunning_at, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`);
    if (!job) return false;
    const attempt = job.dunning_attempt + 1;
    const ids = [job.merchant_id, job.id];
    if (attempt > 3) {
      await closeOpenCharge(client, job.merchant_id, job.current_charge_id);
      const { rows: [canceled] } = await client.query<Subscription>(`
        UPDATE subscriptions SET status = 'canceled', canceled_at = now(), dunning_at = NULL, next_bill_at = NULL
        WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`, ids);
      await queueEvent(client, job.merchant_id, 'subscription.unpaid', canceled, null);
      await queueEvent(client, job.merchant_id, 'subscription.canceled', canceled, null);
    } else {
      const replacement = job.charge_status === 'declined'
        ? await createSandboxBillingCharge(client, baseUrl, job.merchant_id, job.customer_id, job.amount_cents, key, 'PIX', false, false, job.apply_credit) : null;
      const current = replacement?.id ?? job.current_charge_id;
      await client.query(`
        UPDATE subscriptions SET dunning_attempt = $3, current_charge_id = $4,
          dunning_at = GREATEST(dunning_started_at + $5 * interval '1 day', now() + interval '2 days')
        WHERE merchant_id = $1 AND id = $2`, [...ids, attempt, current, attempt * 2 + 1]);
      await queueEvent(client, job.merchant_id, 'subscription.retry', { id: job.id, charge_id: current, attempt }, null);
      if (replacement?.status === 'approved') await updateSubscriptionPayment(client, replacement, key);
      if (job.email && (replacement?.status ?? job.charge_status) === 'pending') await queueMail(client, key, job.merchant_id, `dunning:retry:${job.id}:${job.current_charge_id}:${attempt}`, {
        to: job.email, subject: 'Nova tentativa de pagamento de teste · Orquestrador',
        text: `Tentativa sandbox ${attempt} de 3. Abra o checkout de teste:\n${sandboxCheckoutUrl(baseUrl, current, key)}`,
      });
    }
    return true;
  });
}
