import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

export const customerFields = 'id, name, email, document, tax_id, tags, metadata, created_at, anonymized_at';

const linkedRecords = {
  payments: "SELECT id, kind, amount_cents, method, provider, status, refunded_cents, payer_email, tags, metadata, created_at FROM charges",
  subscriptions: "SELECT id, plan_id, status, created_at, canceled_at, trial_ends_at FROM subscriptions",
  quotes: "SELECT id, description, amount_cents, created_at, charge_id FROM billing_quotes",
  credit_notes: "SELECT id, description, amount_cents, remaining_cents, created_at FROM credit_notes",
  saved_cards: "SELECT id, fixture, created_at, revoked_at FROM saved_cards",
} as const;

async function requireOwner(client: PoolClient, merchant: string, actor: Actor) {
  return actor.kind === 'user' && Boolean((await client.query(`SELECT 1 FROM merchant_members
    WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE`, [merchant, actor.id])).rowCount);
}

export function exportCustomer(db: Pool, merchant: string, id: string, actor: Actor) {
  return transaction(db, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    if (!await requireOwner(client, merchant, actor)) return { error: 'forbidden' as const };
    const { rows: [customer] } = await client.query(`SELECT ${customerFields} FROM customers
      WHERE merchant_id = $1 AND id = $2`, [merchant, id]);
    if (!customer) return { error: 'missing' as const };
    const fetchRecords = async (sql: string) => {
      const { rows } = await client.query(`${sql} WHERE merchant_id = $1 AND customer_id = $2 ORDER BY created_at, id`, [merchant, id]);
      return rows;
    };
    const payments = await fetchRecords(linkedRecords.payments);
    const subscriptions = await fetchRecords(linkedRecords.subscriptions);
    const quotes = await fetchRecords(linkedRecords.quotes);
    const credit_notes = await fetchRecords(linkedRecords.credit_notes);
    const saved_cards = await fetchRecords(linkedRecords.saved_cards);
    const { rows: [billing_details] } = await client.query(`SELECT billing_name, billing_address FROM customer_billing_details
      WHERE merchant_id = $1 AND customer_id = $2`, [merchant, id]);
    const { rows: disputes } = await client.query(`SELECT d.id, d.charge_id, d.status, d.evidence, d.created_at
      FROM disputes d JOIN charges c ON c.merchant_id = d.merchant_id AND c.id = d.charge_id
      WHERE c.merchant_id = $1 AND c.customer_id = $2 ORDER BY d.created_at, d.id`, [merchant, id]);
    await audit(client, merchant, actor, 'customer.data_exported', id);
    return { item: { version: 1, exported_at: new Date(), customer, payments, subscriptions, quotes, credit_notes, saved_cards, disputes,
      ...(billing_details ? { billing_details } : {}) } };
  });
}

export function anonymizeCustomer(db: Pool, merchant: string, id: string, actor: Actor) {
  return transaction(db, async (client) => {
    if (!await requireOwner(client, merchant, actor)) return { error: 'forbidden' as const };
    const args = [merchant, id];
    const { rows: [customer] } = await client.query<{ anonymized_at: Date | null }>(
      'SELECT anonymized_at FROM customers WHERE merchant_id = $1 AND id = $2 FOR NO KEY UPDATE', args);
    if (!customer) return { error: 'missing' as const };
    if (customer.anonymized_at) return { item: { id, anonymized_at: customer.anonymized_at } };
    const { rows: [item] } = await client.query(`UPDATE customers SET name = 'Anonymized customer',
      email = id::text || '@anonymized.invalid', document = NULL, tax_id = NULL, tags = '{}', metadata = '{}', anonymized_at = clock_timestamp()
      WHERE merchant_id = $1 AND id = $2 RETURNING id, anonymized_at`, args);
    await client.query(`UPDATE portal_links SET revoked_at = COALESCE(revoked_at, $3)
      WHERE merchant_id = $1 AND customer_id = $2 AND revoked_at IS NULL`, [...args, item.anonymized_at]);
    await client.query(`UPDATE saved_cards SET revoked_at = $3
      WHERE merchant_id = $1 AND customer_id = $2 AND revoked_at IS NULL`, [...args, item.anonymized_at]);
    await client.query('DELETE FROM customer_billing_details WHERE merchant_id = $1 AND customer_id = $2', args);
    await client.query(`UPDATE charges SET payer_email = NULL, tags = '{}', metadata = '{}'
      WHERE merchant_id = $1 AND customer_id = $2 AND (payer_email IS NOT NULL OR tags <> '{}' OR metadata <> '{}')`, args);
    await client.query(`DELETE FROM charge_risk_signals r USING charges c
      WHERE r.merchant_id = c.merchant_id AND r.charge_id = c.id AND c.merchant_id = $1 AND c.customer_id = $2`, args);
    await client.query(`UPDATE disputes d SET evidence = NULL FROM charges c
      WHERE d.merchant_id = c.merchant_id AND d.charge_id = c.id AND c.merchant_id = $1 AND c.customer_id = $2`, args);
    await client.query("UPDATE billing_quotes SET description = '' WHERE merchant_id = $1 AND customer_id = $2", args);
    await client.query("UPDATE credit_notes SET description = '' WHERE merchant_id = $1 AND customer_id = $2", args);
    await client.query(`UPDATE webhook_deliveries d SET payload = (d.payload::jsonb #- '{data,description}')::text
      FROM webhook_endpoints e WHERE d.endpoint_id = e.id AND e.merchant_id = $1
        AND d.payload::jsonb #>> '{data,customer_id}' = $2::text AND (d.payload::jsonb -> 'data') ? 'description'`, args);
    await client.query(`DELETE FROM email_outbox e USING charges c WHERE e.merchant_id = c.merchant_id
      AND c.merchant_id = $1 AND c.customer_id = $2 AND e.sent_at IS NULL AND e.sending_at IS NULL
      AND (e.id IN ('receipt:' || c.id, 'invoice-overdue:' || c.id, 'dunning:failed:' || c.id, 'dunning:review:' || c.id, 'checkout-recovery:' || c.id)
        OR (e.id LIKE 'dunning:retry:%' AND split_part(e.id, ':', 4) = c.id::text))`, args);
    await client.query(`DELETE FROM email_outbox e USING subscriptions s
      WHERE (e.merchant_id, e.trial_subscription_id) = (s.merchant_id, s.id)
        AND s.merchant_id = $1 AND s.customer_id = $2 AND e.sent_at IS NULL AND e.sending_at IS NULL`, args);
    await audit(client, merchant, actor, 'customer.anonymized', id);
    return { item };
  });
}
