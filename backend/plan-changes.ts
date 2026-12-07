import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createSandboxBillingCharge } from './charges.ts';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Period = {
  source_plan_id: string; target_plan_id: string; period_number: number; customer_id: string;
  starts_at: Date | null; ends_at: Date | null; billing_now: Date;
  source_amount: number; target_amount: number; eligible: boolean;
};
type Quote = {
  source_plan_id: string; target_plan_id: string; period_start: Date; period_end: Date;
  effective_at: Date; adjustment_cents: number;
};
type Change = Quote & { id: string; charge_id: string | null; credit_note_id: string | null };
class ProrationBlocked extends Error {}
const fields = 'id, source_plan_id, target_plan_id, period_start, period_end, effective_at, adjustment_cents, charge_id, credit_note_id';
const lifetime = 10 * 60 * 1000;

async function period(client: PoolClient, merchant: string, subscription: string, plan: string) {
  await client.query('SELECT 1 FROM subscriptions WHERE merchant_id = $1 AND id = $2 FOR UPDATE', [merchant, subscription]);
  return (await client.query<Period>(`
    SELECT s.plan_id AS source_plan_id, target.id AS target_plan_id, s.period_number, s.customer_id,
      p.period_start AS starts_at, s.next_bill_at AS ends_at, sandbox_billing_now(s.merchant_id) AS billing_now,
      source.amount_cents AS source_amount, target.amount_cents AS target_amount,
      s.status = 'active' AND s.paused_at IS NULL AND NOT s.cancel_at_period_end AND s.coupon_code IS NULL
        AND source.billing_mode = 'fixed' AND target.billing_mode = 'fixed' AND source.interval = target.interval
        AND source.id <> target.id AND c.status = 'approved' AND c.credit_cents = 0
        AND NOT EXISTS (SELECT FROM subscription_plan_changes ch WHERE ch.merchant_id = s.merchant_id
          AND ch.subscription_id = s.id AND ch.period_number = s.period_number) AS eligible
    FROM subscriptions s JOIN plans source ON source.merchant_id = s.merchant_id AND source.id = s.plan_id
    JOIN plans target ON target.merchant_id = s.merchant_id AND target.id = $3
    LEFT JOIN subscription_periods p ON p.merchant_id = s.merchant_id AND p.subscription_id = s.id
      AND p.period_number = s.period_number - 1
    LEFT JOIN charges c ON c.merchant_id = s.merchant_id AND c.id = p.charge_id AND c.id = s.current_charge_id
    WHERE s.merchant_id = $1 AND s.id = $2`, [merchant, subscription, plan])).rows[0];
}

function quote(row: Period, effective: number): Quote | undefined {
  const start = row.starts_at?.getTime();
  const end = row.ends_at?.getTime();
  if (!row.eligible || start == null || end == null || effective < start || effective >= end
    || row.billing_now.getTime() >= end) return;
  const delta = (row.target_amount - row.source_amount);
  // Integer arithmetic keeps half-cent ties symmetric, including downgrades.
  const duration = BigInt(end - start);
  const unused = BigInt(end - effective);
  const cents = Number((BigInt(Math.abs(delta)) * unused + duration / 2n) / duration) * Math.sign(delta);
  return { source_plan_id: row.source_plan_id, target_plan_id: row.target_plan_id, period_start: row.starts_at!,
    period_end: row.ends_at!, effective_at: new Date(effective), adjustment_cents: cents || 0 };
}

function sign(secret: Buffer, merchant: string, subscription: string, row: Period, effective: number, issued: number) {
  return createHmac('sha256', secret).update(JSON.stringify(['subscription-plan-preview:v1', merchant, subscription,
    row.source_plan_id, row.target_plan_id, row.period_number, row.starts_at, row.ends_at, effective, issued])).digest('base64url');
}

export function previewPlanChange(db: Pool, merchant: string, subscription: string, plan: string, secret: Buffer,
  authorize: (client: PoolClient) => Promise<void>) {
  return transaction(db, async (client) => {
    await authorize(client);
    const row = await period(client, merchant, subscription, plan);
    if (!row) return { error: 'missing' as const };
    const effective = row.billing_now.getTime();
    const item = quote(row, effective);
    if (!item) return { error: 'state' as const };
    const issued = Date.now();
    return { item: { ...item, preview_token: `${effective}.${issued}.${sign(secret, merchant, subscription, row, effective, issued)}` } };
  });
}

export function applyPlanChange(db: Pool, merchant: string, subscription: string, plan: string, token: string,
  requestKey: string, actor: Actor, baseUrl: string, secret: Buffer, authorize: (client: PoolClient) => Promise<void>) {
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`plan-change:${merchant}:${subscription}:${requestKey}`]);
    const { rows: [prior] } = await client.query<Change & { preview_token: string }>(
      `SELECT ${fields}, preview_token FROM subscription_plan_changes WHERE merchant_id = $1 AND subscription_id = $2 AND request_key = $3`,
      [merchant, subscription, requestKey]);
    if (prior) {
      const { preview_token, ...item } = prior;
      return item.target_plan_id === plan && preview_token === token ? { item, created: false } : { error: 'conflict' as const };
    }
    const row = await period(client, merchant, subscription, plan);
    if (!row) return { error: 'missing' as const };
    const [time, issuedAt, signature] = token.split('.');
    const effective = Number(time);
    const issued = Number(issuedAt);
    const now = row.billing_now.getTime();
    if (now < effective || now >= effective + lifetime || Date.now() >= issued + lifetime
      || !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(secret, merchant, subscription, row, effective, issued)))) {
      return { error: 'preview' as const };
    }
    const proposed = quote(row, effective);
    if (!proposed) return { error: 'state' as const };
    const id = randomUUID();
    const delta = proposed.adjustment_cents;
    let chargeId = null;
    let creditId = null;
    if (delta > 0) {
      const charge = await createSandboxBillingCharge(client, baseUrl, merchant, row.customer_id, delta, secret);
      if (charge.status === 'declined') throw new ProrationBlocked();
      chargeId = charge.id;
    } else if (delta < 0) {
      creditId = randomUUID();
      const { rows: [credit] } = await client.query(`
        INSERT INTO credit_notes (merchant_id, id, customer_id, request_key, description, amount_cents, remaining_cents)
        VALUES ($1, $2, $3, $4, 'Subscription plan proration', $5, $5)
        RETURNING id, customer_id, description, amount_cents, remaining_cents, created_at`, [merchant, creditId, row.customer_id, 'plan-change/' + id, -delta]);
      await audit(client, merchant, actor, 'credit_note.created', creditId);
      await queueEvent(client, merchant, 'credit_note.created', credit, null);
    }
    await client.query('UPDATE subscriptions SET plan_id = $3 WHERE merchant_id = $1 AND id = $2', [merchant, subscription, plan]);
    const { rows: [item] } = await client.query<Change>(`
      INSERT INTO subscription_plan_changes (merchant_id, id, subscription_id, period_number, request_key, preview_token,
        source_plan_id, target_plan_id, period_start, period_end, effective_at, adjustment_cents, charge_id, credit_note_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING ${fields}`,
    [merchant, id, subscription, row.period_number, requestKey, token, proposed.source_plan_id, plan, proposed.period_start,
      proposed.period_end, proposed.effective_at, delta, chargeId, creditId]);
    await audit(client, merchant, actor, 'subscription.plan_changed', subscription);
    await queueEvent(client, merchant, 'subscription.plan_changed', { ...item, subscription_id: subscription }, chargeId);
    return { item, created: true };
  }).catch((error: unknown) => {
    if (error instanceof ProrationBlocked) return { error: 'payment' as const };
    throw error;
  });
}
