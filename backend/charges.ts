import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { digest } from './auth.ts';
import { allocateChargeCredits, reserveChargeCredits } from './charge-credits.ts';
import { recordEvent } from './charge-events.ts';
import { challengeTransition, type ChallengeState, type CheckoutAction } from './checkout-challenge.ts';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';
import { readDunning } from './dunning.ts';
import { invoiceLink } from './invoices.ts';
import type { Payment, Provider, ProviderResult, Status } from './providers.ts';
import { sandboxCheckoutUrl } from './providers.ts';
import type { RecordMetadata } from './record-metadata.ts';
import { evaluateRisk, recordRiskSignals, riskOperator } from './risk.ts';
import { boletoDetails, pixCode } from './sandbox-payment.ts';
import { allocateSplits, saveSplits, type validateSplits } from './splits.ts';
import { heldCancellationDue } from './subscription-calendar.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

export type Charge = Payment & RecordMetadata & {
  merchant_id: string; kind: 'charge' | 'payment_link'; provider: 'sandbox' | 'mercado_pago';
  status: Status | 'partially_refunded' | 'refunded' | 'requires_review' | 'expired'; checkout_url: string | null; provider_id: string | null;
  customer_id: string | null; refunded_cents: number; credit_cents: number;
  boleto_expires_at: Date | null;
  checkout_challenge?: ChallengeState | null;
  created_at: Date; updated_at: Date;
};
export type ChargeInput = Pick<Charge, 'kind' | 'provider' | 'method' | 'amount_cents' | 'payer_email'> & {
  customer_id?: string; splits?: ReturnType<typeof validateSplits>; boleto_due_days?: number; apply_credit?: true;
};
export type Providers = { sandbox: Provider; mercado_pago?: Provider };

export function publicCharge(row: Charge) {
  const { id, amount_cents, method, kind, provider, status, checkout_url, created_at, updated_at, customer_id, refunded_cents } = row;
  return { id, amount_cents, currency: 'BRL', method, kind, provider, status, checkout_url, created_at, updated_at, customer_id, refunded_cents,
    ...(row.checkout_challenge ? { checkout_challenge: row.checkout_challenge } : {}),
    ...(row.credit_cents ? { credit_cents: row.credit_cents } : {}),
    ...(provider === 'sandbox' && method === 'PIX' && status === 'pending' ? { pix_code: pixCode(id, amount_cents) } : {}),
    ...(row.boleto_expires_at ? { boleto: boletoDetails(id, amount_cents, row.boleto_expires_at) } : {}),
  };
}

export async function updateSubscriptionPayment(client: PoolClient, charge: Charge, key: Buffer) {
  const status = charge.status === 'declined' ? 'past_due' : 'active';
  const schedule = status === 'past_due' ? await readDunning(client, charge.merchant_id) : null;
  const intervals = schedule && [...schedule.retry_hours, schedule.grace_hours];
  const { rows: [subscription] } = await client.query<{ id: string }>(`
    UPDATE subscriptions SET status = $3,
      dunning_started_at = CASE WHEN $3 = 'past_due' THEN COALESCE(dunning_started_at, sandbox_billing_now($1)) END,
      dunning_at = CASE WHEN $3 = 'past_due' THEN COALESCE(dunning_at, sandbox_billing_now($1) + ($4::integer[])[1] * interval '1 hour') END,
      dunning_intervals = CASE WHEN $3 = 'past_due' THEN COALESCE(dunning_intervals, $4) END,
      dunning_attempt = CASE WHEN $3 = 'active' THEN 0 ELSE dunning_attempt END
    WHERE merchant_id = $1 AND current_charge_id = $2 AND status <> 'canceled'
    AND (status <> $3 OR ($3 = 'past_due' AND dunning_at IS NULL)) RETURNING id`,
  [charge.merchant_id, charge.id, status, intervals]);
  if (!subscription) return;
  await queueEvent(client, charge.merchant_id, `subscription.${status}`, { id: subscription.id, status }, null);
  if (status === 'past_due' && charge.customer_id) {
    const to = charge.payer_email ?? (await client.query<{ email: string }>(
      'SELECT email FROM customers WHERE merchant_id = $1 AND id = $2', [charge.merchant_id, charge.customer_id])).rows[0]?.email;
    if (to) await queueMail(client, key, charge.merchant_id, 'dunning:failed:' + charge.id, {
      to, subject: 'Falha no pagamento de teste · Orquestrador',
      text: 'O pagamento sandbox da sua assinatura foi recusado.',
    });
  }
}

export async function applyResult(db: Pool, charge: Charge, incoming: ProviderResult | { status: 'expired' } | { checkout: CheckoutAction },
  encryptionKey: Buffer, baseUrl: string) {
  return await transaction(db, async (client) => {
    await client.query('SELECT id FROM subscriptions WHERE merchant_id = $1 AND current_charge_id = $2 FOR UPDATE', [charge.merchant_id, charge.id]);
    const locked = await client.query<Charge>('SELECT * FROM charges WHERE id = $1 AND merchant_id = $2 FOR UPDATE', [charge.id, charge.merchant_id]);
    const old = locked.rows[0];
    if (!old || ['approved', 'declined', 'partially_refunded', 'refunded', 'expired'].includes(old.status)) return old;
    if ((await client.query<{ expired: boolean }>(`
      SELECT COALESCE($1::timestamptz <= clock_timestamp(), false) OR EXISTS (
        SELECT 1 FROM catalog_link_reservations WHERE merchant_id = $2 AND charge_id = $3
          AND released_at IS NULL AND expires_at <= clock_timestamp()
      ) AS expired`, [old.boleto_expires_at, old.merchant_id, old.id])).rows[0].expired) {
      const { rows: [expired] } = await client.query<Charge>(`UPDATE charges SET status = 'expired', checkout_url = NULL, updated_at = now()
        WHERE id = $1 AND merchant_id = $2 RETURNING *`, [old.id, old.merchant_id]);
      await recordEvent(client, old.merchant_id, old.id, 'charge.expired');
      await queueEvent(client, old.merchant_id, 'charge.expired', publicCharge(expired));
      return expired;
    }
    let result: ProviderResult | { status: 'expired' };
    if ('checkout' in incoming) {
      if (old.provider !== 'sandbox' || old.status !== 'pending') return old;
      const transition = challengeTransition(old.method, old.checkout_challenge ?? null, incoming.checkout);
      if (!transition) return old;
      if (transition.state) {
        const { rows: [updated] } = await client.query<Charge>(`UPDATE charges SET checkout_challenge = $3, updated_at = now()
          WHERE merchant_id = $1 AND id = $2 RETURNING *`, [old.merchant_id, old.id, transition.state]);
        await recordEvent(client, old.merchant_id, old.id, 'checkout.challenge.' + transition.state);
        if (!transition.payment) {
          await queueEvent(client, old.merchant_id, 'charge.updated', publicCharge(updated));
          return updated;
        }
      }
      if (!transition.payment) return old;
      result = { status: transition.payment };
    } else result = incoming;
    if (result.status === 'expired' || old.status === 'requires_review'
      || (result.status === 'unknown' && old.status !== 'processing')) return old;
    const { rows } = await client.query<Charge>(`
      UPDATE charges SET status = $3, provider_id = COALESCE($4, provider_id),
      checkout_url = COALESCE($5, checkout_url), updated_at = now()
      WHERE id = $1 AND merchant_id = $2 RETURNING *`,
    [charge.id, charge.merchant_id, result.status, result.provider_id ?? null, result.checkout_url ?? null]);
    if (old.status !== result.status) {
      await recordEvent(client, charge.merchant_id, charge.id, result.status === 'approved' && charge.method === 'PIX' ? 'paid' : result.status);
      await queueEvent(client, charge.merchant_id, 'charge.updated', publicCharge(rows[0]));
      if (result.status === 'approved') {
        const to = old.payer_email ?? (old.customer_id && (await client.query<{ email: string }>(
          'SELECT email FROM customers WHERE merchant_id = $1 AND id = $2', [old.merchant_id, old.customer_id])).rows[0]?.email);
        const amount = (old.amount_cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        if (to) await queueMail(client, encryptionKey, old.merchant_id, 'receipt:' + old.id, {
          to, subject: 'Comprovante de teste · Orquestrador',
          text: `Pagamento sandbox aprovado: ${amount}.\nCobrança: ${old.id}\nFatura PDF: ${invoiceLink(baseUrl, encryptionKey, old.id)}\nEste comprovante não representa dinheiro real.`,
        });
      }
      if (result.status === 'declined' || result.status === 'approved') {
        await updateSubscriptionPayment(client, rows[0], encryptionKey);
      }
    }
    return rows[0];
  });
}

export async function createSandboxBillingCharge(client: PoolClient, baseUrl: string, merchant: string, customer: string | null, amount: number, key: Buffer,
  method: 'PIX' | 'CARD' = 'PIX', savedCard = false, quote = false, applyCredit = false) {
  const id = randomUUID();
  const { rows: [person] } = await client.query<{ email: string }>('SELECT email FROM customers WHERE merchant_id = $1 AND id = $2', [merchant, customer]);
  const credits = applyCredit && customer ? await allocateChargeCredits(client, merchant, customer, amount) : null;
  const due = credits?.due ?? amount;
  const risk = (quote || applyCredit) && due === 0 ? undefined :
    await evaluateRisk(client, merchant, key, { amount, email: person?.email ?? null, ip: null, customer: customer ?? undefined });
  const status = risk?.decision === 'block' ? 'declined' : risk?.decision === 'review' ? 'requires_review'
    : due === 0 || savedCard ? 'approved' : 'pending';
  const applied = status === 'declined' ? 0 : amount - due;
  const { rows: [charge] } = await client.query<Charge>(`
    INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status, checkout_url, customer_id, credit_cents)
    VALUES ($1, $2, $3, $7, 'sandbox', 'charge', $4, $5, $6, $8) RETURNING *`,
  [id, merchant, amount - applied, status, status === 'pending' ? sandboxCheckoutUrl(baseUrl, id, key) : null, customer, method, applied]);
  if (applied) await reserveChargeCredits(client, merchant, id, credits!.allocations);
  if (risk) await recordRiskSignals(client, merchant, id, risk);
  await recordEvent(client, merchant, id, 'created');
  await recordBillingResult(client, charge, baseUrl, key, person?.email);
  await queueEvent(client, merchant, 'charge.created', publicCharge(charge));
  if (risk?.decision) await publishRisk(client, charge, { kind: 'system', id: merchant, ip: null },
    risk.decision === 'block' ? 'risk_blocked' : 'requires_review');
  return charge;
}

async function recordBillingResult(client: PoolClient, charge: Charge, baseUrl: string, key: Buffer, email?: string) {
  if (charge.status === 'pending') {
    await recordEvent(client, charge.merchant_id, charge.id, 'provider_submitted', { provider: 'sandbox' });
    await recordEvent(client, charge.merchant_id, charge.id, 'pending');
  } else if (charge.status === 'approved') {
    await recordEvent(client, charge.merchant_id, charge.id, 'paid');
    if (email) await queueMail(client, key, charge.merchant_id, 'receipt:' + charge.id, {
      to: email, subject: 'Comprovante de teste · Orquestrador',
      text: `Pagamento sandbox aprovado.\nFatura PDF: ${invoiceLink(baseUrl, key, charge.id)}\nEste comprovante não representa dinheiro real.`,
    });
  }
}

export async function createCharge(db: Pool, providers: Providers, merchant: string, key: string, input: ChargeInput,
  encryptionKey: Buffer, baseUrl: string, actor: Actor, ip: string | null) {
  const hash = digest(JSON.stringify(input));
  const { charge, created, conflict, customerMissing, splitsInvalid } = await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${merchant}:${key}`]);
    const existing = await client.query<Charge & { request_hash: string }>(`
      SELECT c.*, i.request_hash FROM idempotency_keys i
      JOIN charges c ON c.id = i.charge_id AND c.merchant_id = i.merchant_id
      WHERE i.merchant_id = $1 AND i.key = $2`, [merchant, key]);
    if (existing.rows[0]) return { charge: existing.rows[0], created: false, conflict: existing.rows[0].request_hash !== hash };
    const customer = input.customer_id && (await client.query<{ email: string }>(
      `SELECT email FROM customers WHERE merchant_id = $1 AND id = $2 AND anonymized_at IS NULL
      ${input.apply_credit ? 'FOR NO KEY UPDATE' : 'FOR SHARE'}`, [merchant, input.customer_id])).rows[0];
    if (input.customer_id && !customer) return { customerMissing: true };
    if (!providers[input.provider]) return {};
    const credits = input.apply_credit ? await allocateChargeCredits(client, merchant, input.customer_id!, input.amount_cents) : null;
    const split = input.splits?.length ? await allocateSplits(client, merchant, input.amount_cents, input.splits) : undefined;
    if (input.splits?.length && !split) return { splitsInvalid: true };
    const covered = credits?.due === 0;
    const risk = covered ? undefined : await evaluateRisk(client, merchant, encryptionKey, {
      amount: input.amount_cents, email: input.payer_email ?? (customer ? customer.email : null), ip, customer: input.customer_id,
    });
    const status = covered ? 'approved' : risk?.decision === 'block' ? 'declined' : risk?.decision === 'review' ? 'requires_review' : 'processing';
    const applied = credits && status !== 'declined' ? input.amount_cents - credits.due : 0;
    const { rows } = await client.query<Charge>(`
      INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status, payer_email, customer_id, split_fee_bps, boleto_expires_at, credit_cents)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
        CASE WHEN $4 = 'BOLETO' THEN (((clock_timestamp() AT TIME ZONE 'UTC')::date + $11::integer + 1)::timestamp AT TIME ZONE 'UTC') END, $12)
      RETURNING *`,
    [randomUUID(), merchant, input.amount_cents - applied, input.method, input.provider, input.kind, status, input.payer_email, input.customer_id ?? null,
      split?.fee ?? null, input.boleto_due_days ?? 3, applied]);
    if (split) await saveSplits(client, merchant, rows[0].id, split.allocations);
    if (applied) await reserveChargeCredits(client, merchant, rows[0].id, credits!.allocations);
    if (risk) await recordRiskSignals(client, merchant, rows[0].id, risk);
    await client.query('INSERT INTO idempotency_keys VALUES ($1, $2, $3, $4)', [merchant, key, hash, rows[0].id]);
    await recordEvent(client, merchant, rows[0].id, 'created');
    if (covered) await recordBillingResult(client, rows[0], baseUrl, encryptionKey, customer ? customer.email : undefined);
    await queueEvent(client, merchant, 'charge.created', publicCharge(rows[0]));
    if (risk?.decision) await publishRisk(client, rows[0], actor, risk.decision === 'block' ? 'risk_blocked' : 'requires_review');
    return { charge: rows[0], created: true };
  });
  if (!charge || !created || charge.status !== 'processing') return { charge, created, conflict, customerMissing, splitsInvalid };
  return { charge: await submitCharge(db, providers, charge, encryptionKey, baseUrl), created };
}

async function submitCharge(db: Pool, providers: Providers, charge: Charge, encryptionKey: Buffer, baseUrl: string) {
  await transaction(db, (client) => recordEvent(client, charge.merchant_id, charge.id, 'provider_submitted', { provider: charge.provider }));
  const provider = providers[charge.provider]!;
  let result: ProviderResult;
  try {
    result = await provider.create(charge);
  } catch {
    result = { status: 'unknown' };
  }
  return applyResult(db, charge, result, encryptionKey, baseUrl);
}

export async function publishRisk(client: PoolClient, charge: Charge, actor: Actor, event: string) {
  await recordEvent(client, charge.merchant_id, charge.id, event);
  await audit(client, charge.merchant_id, actor, 'charge.' + event, charge.id);
  await queueEvent(client, charge.merchant_id, 'charge.' + event, publicCharge(charge));
}

export async function reviewCharge(db: Pool, providers: Providers, merchant: string, id: string, actor: Actor,
  outcome: 'approve' | 'decline', encryptionKey: Buffer, baseUrl: string) {
  const result = await transaction(db, async (client) => {
    if (!await riskOperator(client, merchant, actor)) return { error: 'forbidden' as const };
    const { rows: [subscription] } = await client.query<{
      canceled: boolean; cancel_due: boolean; email: string; dunning_attempt: number; retry_count: number;
    }>(`
      SELECT s.status = 'canceled' AS canceled, s.cancel_at_period_end AND s.next_bill_at <= sandbox_billing_now(s.merchant_id)
        AND (s.cancel_requested_at IS NULL OR s.next_bill_at >= s.cancel_requested_at
          OR (${heldCancellationDue})) AS cancel_due, c.email, s.dunning_attempt, cardinality(s.dunning_intervals) - 1 AS retry_count
      FROM subscriptions s JOIN customers c ON c.merchant_id = s.merchant_id AND c.id = s.customer_id
      JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      WHERE s.merchant_id = $1 AND s.current_charge_id = $2 FOR UPDATE OF s`, [merchant, id]);
    const charge = (await client.query<Charge>('SELECT * FROM charges WHERE merchant_id = $1 AND id = $2 FOR UPDATE', [merchant, id])).rows[0];
    if (!charge) return { error: 'missing' as const };
    if (charge.status !== 'requires_review' || subscription?.canceled || subscription?.cancel_due) return { error: 'state' as const };
    if (subscription) {
      const status = outcome === 'decline' ? 'declined' : charge.amount_cents === 0 ? 'approved' : 'pending';
      const { rows: [updated] } = await client.query<Charge>(`UPDATE charges SET status = $3, checkout_url = $4, updated_at = now()
        WHERE merchant_id = $1 AND id = $2 RETURNING *`,
      [merchant, id, status, status === 'pending' ? sandboxCheckoutUrl(baseUrl, id, encryptionKey) : null]);
      await publishRisk(client, updated, actor, outcome === 'approve' ? 'review_approved' : 'review_declined');
      await recordBillingResult(client, updated, baseUrl, encryptionKey, subscription.email);
      await queueEvent(client, merchant, 'charge.updated', publicCharge(updated));
      await client.query(`UPDATE subscriptions SET dunning_at = GREATEST(dunning_at,
          sandbox_billing_now($1) + dunning_intervals[dunning_attempt + 1] * interval '1 hour')
        WHERE merchant_id = $1 AND current_charge_id = $2 AND dunning_at IS NOT NULL`, [merchant, id]);
      if (status !== 'pending') await updateSubscriptionPayment(client, updated, encryptionKey);
      else if (subscription.dunning_attempt > 0) await queueMail(client, encryptionKey, merchant, 'dunning:review:' + id, {
        to: subscription.email, subject: 'Nova tentativa de pagamento de teste · Orquestrador',
        text: `Tentativa sandbox ${subscription.dunning_attempt} de ${subscription.retry_count}. Abra o checkout de teste:\n${updated.checkout_url}`,
      });
      return { charge: updated };
    }
    if (outcome === 'approve' && !providers[charge.provider]) return { error: 'provider' as const };
    const status = outcome === 'approve' ? 'processing' : 'declined';
    const { rows: [updated] } = await client.query<Charge>(`UPDATE charges SET status = $3, updated_at = now()
      WHERE merchant_id = $1 AND id = $2 RETURNING *`, [merchant, id, status]);
    await publishRisk(client, updated, actor, outcome === 'approve' ? 'review_approved' : 'review_declined');
    return { charge: updated };
  });
  if (!result.charge || result.charge.status !== 'processing') return result;
  return { charge: await submitCharge(db, providers, result.charge, encryptionKey, baseUrl) };
}

export async function reconcileOne(db: Pool, providers: Providers, encryptionKey: Buffer, baseUrl: string) {
  const { rows } = await db.query<Charge>(`
    UPDATE charges SET updated_at = now() WHERE id = (
      SELECT id FROM charges WHERE (status = 'processing' AND updated_at < now() - interval '30 seconds')
        OR (provider = 'mercado_pago' AND status IN ('unknown', 'pending') AND updated_at < now() - interval '60 seconds')
      ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED
    ) RETURNING *`);
  const charge = rows[0];
  if (!charge) return;
  const provider = providers[charge.provider];
  let result: ProviderResult | undefined;
  try {
    // A local checkout has no external side effects and can be recreated safely.
    result = charge.provider === 'sandbox' ? await provider?.create(charge) : await provider?.reconcile(charge);
  } catch {
    // A failed status read cannot tell us whether money moved.
  }
  if (result || charge.status === 'processing') await applyResult(db, charge, result ?? { status: 'unknown' }, encryptionKey, baseUrl);
}

export async function expireBoletoOne(db: Pool, encryptionKey: Buffer, baseUrl: string) {
  const { rows: [charge] } = await db.query<Charge>(`SELECT * FROM charges
    WHERE boleto_expires_at IS NOT NULL AND boleto_expires_at <= statement_timestamp()
      AND status IN ('processing','pending','unknown','requires_review')
    ORDER BY boleto_expires_at, id LIMIT 1`);
  if (charge) await applyResult(db, charge, { status: 'expired' }, encryptionKey, baseUrl);
}

export async function expireCatalogCheckoutOne(db: Pool, encryptionKey: Buffer, baseUrl: string) {
  const { rows: [charge] } = await db.query<Charge>(`SELECT c.* FROM catalog_link_reservations r
    JOIN charges c ON c.merchant_id = r.merchant_id AND c.id = r.charge_id
    WHERE r.released_at IS NULL AND r.expires_at <= clock_timestamp()
      AND c.status IN ('pending','requires_review','processing','unknown')
    ORDER BY r.expires_at, r.charge_id LIMIT 1`);
  if (charge) await applyResult(db, charge, { status: 'expired' }, encryptionKey, baseUrl);
}
