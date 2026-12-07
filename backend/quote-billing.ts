import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createSandboxBillingCharge } from './charges.ts';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Resource = 'quotes' | 'credit-notes';
type Input = { customer_id: string; description: string; amount_cents: number };
type Row = Input & { id: string; created_at: Date };
type Quote = Row & { charge_id: string | null; credit_cents: number; invoice_number: string | null };
type Credit = Row & { remaining_cents: number };
type Authorize = (client: PoolClient) => Promise<void>;
const fields = 'id, customer_id, description, amount_cents, created_at';
const quoteSelect = `SELECT q.id, q.customer_id, q.description, q.amount_cents, q.created_at, q.charge_id,
  q.credit_cents, i.number::text AS invoice_number FROM billing_quotes q
  LEFT JOIN invoices i ON i.merchant_id = q.merchant_id AND i.charge_id = q.charge_id`;
const creditSelect = `SELECT ${fields}, remaining_cents FROM credit_notes`;

export async function listQuoteBilling(db: Pool, merchant: string, resource: Resource, limit: number, offset: number) {
  const [select, alias] = resource === 'quotes' ? [quoteSelect, 'q.'] : [creditSelect, ''];
  return (await db.query<Quote | Credit>(`${select} WHERE ${alias}merchant_id = $1
    ORDER BY ${alias}created_at DESC, ${alias}id DESC LIMIT $2 OFFSET $3`, [merchant, limit, offset])).rows;
}

async function readQuote(client: PoolClient, merchant: string, id: string) {
  return (await client.query<Quote>(`${quoteSelect} WHERE q.merchant_id = $1 AND q.id = $2`, [merchant, id])).rows[0];
}

export function createQuoteBilling(db: Pool, merchant: string, resource: Resource, input: Input, key: string, actor: Actor, authorize: Authorize) {
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`quote-billing:${resource}:${merchant}:${key}`]);
    const table = resource === 'quotes' ? 'billing_quotes' : 'credit_notes';
    const [select, alias] = resource === 'quotes' ? [quoteSelect, 'q.'] : [creditSelect, ''];
    const { rows: [previous] } = await client.query<Quote | Credit>(
      `${select} WHERE ${alias}merchant_id = $1 AND ${alias}request_key = $2`, [merchant, key]);
    if (previous) return previous.customer_id === input.customer_id && previous.description === input.description
      && previous.amount_cents === input.amount_cents ? { item: previous, created: false } : { error: 'conflict' as const };
    if (!(await client.query('SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2 FOR SHARE', [merchant, input.customer_id])).rowCount) {
      return { error: 'missing' as const };
    }
    const id = randomUUID();
    const creditColumn = resource === 'credit-notes' ? ', remaining_cents' : '';
    const creditValue = resource === 'credit-notes' ? ', $6' : '';
    await client.query(`INSERT INTO ${table} (merchant_id, id, request_key, customer_id, description, amount_cents${creditColumn})
      VALUES ($1, $2, $3, $4, $5, $6${creditValue})`, [merchant, id, key, input.customer_id, input.description, input.amount_cents]);
    const { rows: [item] } = await client.query<Quote | Credit>(
      `${select} WHERE ${alias}merchant_id = $1 AND ${alias}id = $2`, [merchant, id]);
    const event = resource === 'quotes' ? 'quote.created' : 'credit_note.created';
    await audit(client, merchant, actor, event, id);
    await queueEvent(client, merchant, event, item, null);
    return { item, created: true };
  });
}

export function convertQuote(db: Pool, merchant: string, id: string, actor: Actor, authorize: Authorize, baseUrl: string, secret: Buffer) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows: [quote] } = await client.query<Quote>(`SELECT ${fields}, charge_id, credit_cents FROM billing_quotes
      WHERE merchant_id = $1 AND id = $2 FOR UPDATE`, [merchant, id]);
    if (!quote) return { error: 'missing' as const };
    if (quote.charge_id) return { item: await readQuote(client, merchant, id), created: false };
    await client.query('SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2 FOR NO KEY UPDATE', [merchant, quote.customer_id]);
    const { rows: credits } = await client.query<Pick<Credit, 'id' | 'remaining_cents'>>(`SELECT id, remaining_cents
      FROM credit_notes WHERE merchant_id = $1 AND customer_id = $2 AND remaining_cents > 0
      ORDER BY created_at, id FOR UPDATE`, [merchant, quote.customer_id]);
    let due = quote.amount_cents;
    const applied = [];
    for (const credit of credits) {
      if (!due) break;
      const amount = Math.min(due, credit.remaining_cents);
      applied.push({ id: credit.id, amount });
      due -= amount;
    }
    const charge = await createSandboxBillingCharge(client, baseUrl, merchant, quote.customer_id, due, secret, 'PIX', false, true);
    for (const credit of charge.status === 'declined' ? [] : applied) {
      await client.query('UPDATE credit_notes SET remaining_cents = remaining_cents - $3 WHERE merchant_id = $1 AND id = $2',
        [merchant, credit.id, credit.amount]);
      await client.query(`INSERT INTO quote_credit_applications (merchant_id, quote_id, credit_note_id, amount_cents)
        VALUES ($1, $2, $3, $4)`, [merchant, id, credit.id, credit.amount]);
    }
    await client.query('UPDATE billing_quotes SET charge_id = $3, credit_cents = $4 WHERE merchant_id = $1 AND id = $2',
      [merchant, id, charge.id, charge.status === 'declined' ? 0 : quote.amount_cents - due]);
    const item = await readQuote(client, merchant, id);
    await audit(client, merchant, actor, 'quote.converted', id);
    await queueEvent(client, merchant, 'quote.converted', item, charge.id);
    return { item, created: true };
  });
}
