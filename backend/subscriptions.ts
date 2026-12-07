import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createSandboxBillingCharge, publicCharge, publishRisk, updateSubscriptionPayment, type Charge } from './charges.ts';
import { recordEvent } from './charge-events.ts';
import { discountedAmount } from './coupons.ts';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';
import { defaultDunning } from './dunning.ts';
import { sandboxCheckoutUrl } from './providers.ts';
import { heldCancellationDue } from './subscription-calendar.ts';
import { copyMeteredInvoice, periodUsage, saveMeteredInvoice } from './subscription-usage.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Subscription = {
  id: string; plan_id: string; customer_id: string; status: 'active' | 'past_due' | 'canceled';
  cancel_at_period_end: boolean; next_bill_at: Date | null; created_at: Date; current_charge_id: string | null;
  coupon_code: string | null; dunning_at: Date | null; apply_credit: boolean;
  paused_at: Date | null; resume_at: Date | null; trial_ends_at: Date | null;
};
export const subscriptionFields = 'id, plan_id, customer_id, status, cancel_at_period_end, next_bill_at, created_at, current_charge_id, coupon_code, dunning_at, apply_credit, paused_at, resume_at, trial_ends_at';
export const planFields = 'id, name, amount_cents, interval, trial_days, trial_reminder_days, billing_mode, created_at';

export async function createSubscription(db: Pool, merchant: string, plan: string, customer: string, code: string | null, applyCredit = false,
  authorize?: (client: PoolClient) => Promise<void>) {
  return transaction(db, async (client) => {
    await authorize?.(client);
    if (!(await client.query(`SELECT 1 FROM plans p JOIN customers c ON c.merchant_id = p.merchant_id
      WHERE p.merchant_id = $1 AND p.id = $2 AND c.id = $3 AND c.anonymized_at IS NULL FOR SHARE OF c`,
    [merchant, plan, customer])).rowCount) return { subscription: undefined };
    const coupon = code && (await client.query<{ kind: string; value: number; periods: number | null }>(`
      UPDATE coupons SET redeemed = redeemed + 1 WHERE merchant_id = $1 AND code = $2 AND archived_at IS NULL
        AND (expires_at IS NULL OR expires_at > now()) AND (max_redemptions IS NULL OR redeemed < max_redemptions)
      RETURNING kind, value, periods`, [merchant, code])).rows[0];
    if (code && !coupon) return { couponUnavailable: true };
    const { rows: [subscription] } = await client.query<Subscription>(`
      INSERT INTO subscriptions (id, merchant_id, plan_id, customer_id, status, billing_anchor, next_bill_at,
        coupon_code, discount_kind, discount_value, discount_periods, apply_credit, trial_ends_at)
      SELECT $1, p.merchant_id, p.id, c.id, 'active', due.at,
        CASE WHEN p.billing_mode = 'metered' THEN
          ((due.at AT TIME ZONE 'UTC') + ('1 ' || p.interval)::interval) AT TIME ZONE 'UTC' ELSE due.at END,
        $5, $6, $7, $8, $9, CASE WHEN p.trial_days > 0 THEN due.at END
      FROM plans p JOIN customers c ON c.merchant_id = p.merchant_id
      CROSS JOIN LATERAL (SELECT sandbox_billing_now(p.merchant_id) + p.trial_days * interval '24 hours' AS at) due
      WHERE p.merchant_id = $2 AND p.id = $3 AND c.id = $4 RETURNING ${subscriptionFields}`,
    [randomUUID(), merchant, plan, customer, code, coupon ? coupon.kind : null, coupon ? coupon.value : null, coupon ? coupon.periods : null, applyCredit]);
    if (subscription) await queueEvent(client, merchant, 'subscription.created', subscription, null);
    return { subscription };
  });
}

export async function scheduleCancellation(db: Pool, merchant: string, id: string, customer?: string,
  authorize?: (client: PoolClient) => Promise<void>) {
  return transaction(db, async (client) => {
    await authorize?.(client);
    return scheduleCancellationInTransaction(client, merchant, id, customer);
  });
}

export async function scheduleCancellationInTransaction(client: PoolClient, merchant: string, id: string, customer?: string) {
    const { rows: [subscription] } = await client.query<Subscription>(`
      UPDATE subscriptions SET cancel_at_period_end = true, cancel_requested_at = sandbox_billing_now($1),
        next_bill_at = next_bill_at + COALESCE(sandbox_billing_now($1) - paused_at, interval '0'),
        billing_anchor = billing_anchor + COALESCE(sandbox_billing_now($1) - paused_at, interval '0'),
        trial_ends_at = CASE WHEN trial_ends_at > paused_at THEN trial_ends_at + (sandbox_billing_now($1) - paused_at) ELSE trial_ends_at END,
        paused_at = NULL, resume_at = NULL
      WHERE merchant_id = $1 AND id = $2
        AND ($3::uuid IS NULL OR customer_id = $3) AND NOT cancel_at_period_end AND status <> 'canceled' RETURNING ${subscriptionFields}`, [merchant, id, customer ?? null]);
    if (!subscription) return (await client.query<Subscription>(
      `SELECT ${subscriptionFields} FROM subscriptions WHERE merchant_id = $1 AND id = $2
       AND ($3::uuid IS NULL OR customer_id = $3)`, [merchant, id, customer ?? null])).rows[0];
    await queueEvent(client, merchant, 'subscription.cancel_scheduled', subscription, null);
    return subscription;
}

async function resumeInTransaction(client: PoolClient, merchant: string, id: string, automatic: boolean) {
  const shift = '(COALESCE(LEAST(resume_at, sandbox_billing_now($1)), sandbox_billing_now($1)) - paused_at)';
  const { rows: [subscription] } = await client.query<Subscription>(`
    UPDATE subscriptions SET
      billing_anchor = billing_anchor + ${shift},
      next_bill_at = next_bill_at + ${shift},
      trial_ends_at = CASE WHEN trial_ends_at > paused_at THEN trial_ends_at + ${shift} ELSE trial_ends_at END,
      paused_at = NULL, resume_at = NULL
    WHERE merchant_id = $1 AND id = $2 AND paused_at IS NOT NULL
      AND (NOT $3 OR resume_at <= sandbox_billing_now($1)) RETURNING ${subscriptionFields}`, [merchant, id, automatic]);
  if (subscription) await queueEvent(client, merchant, 'subscription.resumed', subscription, null);
  return subscription;
}

export function resumeSubscriptionOne(db: Pool) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ merchant_id: string; id: string }>(`
      SELECT merchant_id, id FROM subscriptions WHERE resume_at <= sandbox_billing_now(merchant_id)
      ORDER BY resume_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!job) return false;
    if (!await resumeInTransaction(client, job.merchant_id, job.id, true)) return false;
    await audit(client, job.merchant_id, { kind: 'system', id: job.merchant_id, ip: null }, 'subscription.resumed', job.id);
    return true;
  });
}

export function changeSubscriptionPause(db: Pool, merchant: string, id: string, action: 'pause' | 'resume', at: Date | null,
  requestKey: string, actor: Actor, authorize: (client: PoolClient) => Promise<void>) {
  return transaction(db, async (client) => {
    await authorize(client);
    const locked = await client.query('SELECT 1 FROM subscriptions WHERE merchant_id = $1 AND id = $2 FOR UPDATE', [merchant, id]);
    if (!locked.rowCount) return { error: 'missing' as const };
    const fingerprint = JSON.stringify([action, at]);
    const { rows: [prior] } = await client.query<{ fingerprint: string; response: Subscription }>(`
      SELECT fingerprint, response FROM subscription_pause_requests
      WHERE merchant_id = $1 AND subscription_id = $2 AND request_key = $3`, [merchant, id, requestKey]);
    if (prior) return prior.fingerprint === fingerprint ? { item: prior.response } : { error: 'conflict' as const };
    if (at) {
      const { rows: [range] } = await client.query<{ valid: boolean }>(`
        SELECT $2::timestamptz > sandbox_billing_now($1)
          AND $2::timestamptz <= sandbox_billing_now($1) + interval '366 days' AS valid`, [merchant, at]);
      if (!range.valid) return { error: 'date' as const };
    }
    const item = action === 'resume' ? await resumeInTransaction(client, merchant, id, false) :
      (await client.query<Subscription>(`
        UPDATE subscriptions s SET paused_at = sandbox_billing_now($1), resume_at = $3
        WHERE s.merchant_id = $1 AND s.id = $2 AND s.paused_at IS NULL AND s.status = 'active'
          AND NOT s.cancel_at_period_end AND s.dunning_at IS NULL AND s.next_bill_at > sandbox_billing_now($1)
          AND (s.current_charge_id IS NULL OR EXISTS (
            SELECT 1 FROM charges c WHERE c.merchant_id = $1 AND c.id = s.current_charge_id
              AND c.status IN ('approved', 'partially_refunded', 'refunded')))
        RETURNING ${subscriptionFields}`, [merchant, id, at])).rows[0];
    if (!item) return { error: 'state' as const };
    const event = action === 'pause' ? 'subscription.paused' : 'subscription.resumed';
    if (action === 'pause') await queueEvent(client, merchant, event, item, null);
    await audit(client, merchant, actor, event, id);
    await client.query(`INSERT INTO subscription_pause_requests (merchant_id, subscription_id, request_key, fingerprint, response)
      VALUES ($1, $2, $3, $4, $5)`, [merchant, id, requestKey, fingerprint, item]);
    return { item };
  });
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
      billing_mode: string; usage_start: Date; fixed_period_end: Date; cancel_requested_at: Date | null;
    }>(`
      SELECT s.*, p.amount_cents, p.interval, p.billing_mode, c.status AS charge_status, cancellation.due AS cancel_due,
        ((s.billing_anchor AT TIME ZONE 'UTC') + (s.period_number + 1) * ('1 ' || p.interval)::interval) AT TIME ZONE 'UTC' AS fixed_period_end,
        ((s.billing_anchor AT TIME ZONE 'UTC') + s.period_number * ('1 ' || p.interval)::interval) AT TIME ZONE 'UTC' AS usage_start
      FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      LEFT JOIN charges c ON c.merchant_id = s.merchant_id AND c.id = s.current_charge_id
      CROSS JOIN LATERAL (
        SELECT s.cancel_at_period_end AND (
          (p.billing_mode = 'fixed' AND (s.period_number > 0 OR p.trial_days > 0)
            AND s.next_bill_at <= sandbox_billing_now(s.merchant_id)
            AND (s.cancel_requested_at IS NULL OR s.next_bill_at >= s.cancel_requested_at
              OR (c.status = 'requires_review' AND (${heldCancellationDue}))))
          OR (p.billing_mode = 'metered' AND s.period_number = 0
            AND s.cancel_requested_at <= s.trial_ends_at AND s.trial_ends_at <= sandbox_billing_now(s.merchant_id))) AS due
      ) cancellation
      WHERE s.paused_at IS NULL AND s.status <> 'canceled'
        AND (cancellation.due OR (s.next_bill_at <= sandbox_billing_now(s.merchant_id)
          AND s.dunning_at IS NULL AND c.status IS DISTINCT FROM 'requires_review'))
      ORDER BY s.next_bill_at, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`);
    if (!job) return false;
    if (job.cancel_due) {
      if (job.current_charge_id) await closeOpenCharge(client, job.merchant_id, job.current_charge_id);
      const { rows: [canceled] } = await client.query<Subscription>(`
        UPDATE subscriptions SET status = 'canceled', canceled_at = sandbox_billing_now($1), next_bill_at = NULL, dunning_at = NULL
        WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`, [job.merchant_id, job.id]);
      await queueEvent(client, job.merchant_id, 'subscription.canceled', canceled, null);
      return true;
    }
    const metered = job.billing_mode === 'metered';
    const quantity = metered ? await periodUsage(client, job.merchant_id, job.id, job.period_number) : null;
    const amount = discountedAmount(job.amount_cents * (quantity ?? 1), job.period_number, job.discount_kind, job.discount_value, job.discount_periods);
    const charge = await createSandboxBillingCharge(client, baseUrl, job.merchant_id, job.customer_id, amount, key, 'PIX',
      false, metered && amount === 0, job.apply_credit);
    await client.query(`INSERT INTO subscription_periods (merchant_id, subscription_id, period_number, period_start, charge_id, period_end, usage_quantity)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [job.merchant_id, job.id, job.period_number, metered ? job.usage_start : job.next_bill_at, charge.id,
      metered ? job.next_bill_at : job.fixed_period_end, quantity]);
    if (metered) await saveMeteredInvoice(client, job.merchant_id, charge.id, {
      quantity: quantity!, unit_amount_cents: job.amount_cents, period_start: job.usage_start, period_end: job.next_bill_at!,
    });
    const missed = job.current_charge_id && !['approved', 'partially_refunded', 'refunded'].includes(job.charge_status ?? '');
    const final = metered && job.cancel_at_period_end && (!job.cancel_requested_at || job.cancel_requested_at <= job.next_bill_at!);
    const { rows: [billed] } = await client.query<Subscription>(`
      UPDATE subscriptions SET current_charge_id = $3, period_number = period_number + 1,
        next_bill_at = CASE WHEN $6 THEN NULL ELSE
          ((billing_anchor AT TIME ZONE 'UTC') + (period_number + $7) * $5::interval) AT TIME ZONE 'UTC' END,
        status = CASE WHEN $6 THEN 'canceled' ELSE $4 END,
        canceled_at = CASE WHEN $6 THEN sandbox_billing_now($1) ELSE canceled_at END
      WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`,
    [job.merchant_id, job.id, charge.id, charge.status === 'approved' ? 'active' : missed ? 'past_due' : job.status,
      job.interval === 'month' ? '1 month' : '1 year', final, metered ? 2 : 1]);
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
      charge_status: string; amount_cents: number; email: string; apply_credit: boolean; dunning_intervals: number[];
    }>(`
      SELECT s.id, s.merchant_id, s.customer_id, s.current_charge_id, s.dunning_attempt,
        COALESCE(s.dunning_intervals, $1) AS dunning_intervals, c.status AS charge_status,
        c.amount_cents + c.credit_cents AS amount_cents, s.apply_credit, COALESCE(c.payer_email, customer.email) AS email
      FROM subscriptions s JOIN charges c ON c.merchant_id = s.merchant_id AND c.id = s.current_charge_id
      JOIN customers customer ON customer.merchant_id = s.merchant_id AND customer.id = s.customer_id
      WHERE s.status = 'past_due' AND s.dunning_at <= sandbox_billing_now(s.merchant_id) AND c.status <> 'requires_review'
        AND (NOT s.cancel_at_period_end OR s.next_bill_at > sandbox_billing_now(s.merchant_id) OR s.next_bill_at < s.cancel_requested_at)
      ORDER BY s.dunning_at, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED`, [[...defaultDunning.retry_hours, defaultDunning.grace_hours]]);
    if (!job) return false;
    const attempt = job.dunning_attempt + 1;
    const ids = [job.merchant_id, job.id];
    const count = job.dunning_intervals.length - 1;
    if (attempt > count) {
      await closeOpenCharge(client, job.merchant_id, job.current_charge_id);
      const { rows: [canceled] } = await client.query<Subscription>(`
        UPDATE subscriptions SET status = 'canceled', canceled_at = sandbox_billing_now($1), dunning_at = NULL, next_bill_at = NULL
        WHERE merchant_id = $1 AND id = $2 RETURNING ${subscriptionFields}`, ids);
      await queueEvent(client, job.merchant_id, 'subscription.unpaid', canceled, null);
      await queueEvent(client, job.merchant_id, 'subscription.canceled', canceled, null);
    } else {
      const replacement = job.charge_status === 'declined'
        ? await createSandboxBillingCharge(client, baseUrl, job.merchant_id, job.customer_id, job.amount_cents, key, 'PIX', false, false, job.apply_credit) : null;
      if (replacement) {
        await copyMeteredInvoice(client, job.merchant_id, job.current_charge_id, replacement.id);
        await client.query('UPDATE subscription_periods SET charge_id = $3 WHERE merchant_id = $1 AND charge_id = $2',
          [job.merchant_id, job.current_charge_id, replacement.id]);
      }
      const current = replacement?.id ?? job.current_charge_id;
      await client.query(`
        UPDATE subscriptions SET dunning_attempt = $3, current_charge_id = $4,
          dunning_at = sandbox_billing_now($1) + $5 * interval '1 hour'
        WHERE merchant_id = $1 AND id = $2`, [...ids, attempt, current, job.dunning_intervals[attempt]]);
      await queueEvent(client, job.merchant_id, 'subscription.retry', { id: job.id, charge_id: current, attempt }, null);
      if (replacement?.status === 'approved') await updateSubscriptionPayment(client, replacement, key);
      if (job.email && (replacement?.status ?? job.charge_status) === 'pending') await queueMail(client, key, job.merchant_id, `dunning:retry:${job.id}:${job.current_charge_id}:${attempt}`, {
        to: job.email, subject: 'Nova tentativa de pagamento de teste · Orquestrador',
        text: `Tentativa sandbox ${attempt} de ${count}. Abra o checkout de teste:\n${sandboxCheckoutUrl(baseUrl, current, key)}`,
      });
    }
    return true;
  });
}
