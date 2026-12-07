import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createSandboxBillingCharge } from './charges.ts';
import { transaction } from './db.ts';
import { saveChargeTax, taxAmounts, type TaxRate } from './tax.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Resource = 'quotes' | 'credit-notes';
type Input = { customer_id: string; description: string; amount_cents: number; tax_rate?: TaxRate | null };
type Row = Input & { id: string; created_at: Date };
type Quote = Row & { charge_id: string | null; credit_cents: number; invoice_number: string | null };
type Credit = Row & { remaining_cents: number };
type Authorize = (client: PoolClient) => Promise<void>;
const fields = 'id, customer_id, description, amount_cents, created_at';
const quoteSelect = `SELECT q.id, q.customer_id, q.description, q.amount_cents, q.created_at, q.charge_id,
  q.credit_cents, q.tax_rate, i.number::text AS invoice_number FROM billing_quotes q
  LEFT JOIN invoices i ON i.merchant_id = q.merchant_id AND i.charge_id = q.charge_id`;
const creditSelect = `SELECT ${fields}, remaining_cents FROM credit_notes`;
const withQuoteTax = (quote: Quote) => quote.tax_rate ? { ...quote, ...taxAmounts(quote.amount_cents, quote.tax_rate) } : quote;

export async function listQuoteBilling(db: Pool, merchant: string, resource: Resource, limit: number, offset: number) {
  const [select, alias] = resource === 'quotes' ? [quoteSelect, 'q.'] : [creditSelect, ''];
  const { rows } = await db.query<Quote | Credit>(`${select} WHERE ${alias}merchant_id = $1
    ORDER BY ${alias}created_at DESC, ${alias}id DESC LIMIT $2 OFFSET $3`, [merchant, limit, offset]);
  return rows.map((row) => 'charge_id' in row ? withQuoteTax(row) : row);
}

async function readQuote(client: PoolClient, merchant: string, id: string) {
  return withQuoteTax((await client.query<Quote>(`${quoteSelect} WHERE q.merchant_id = $1 AND q.id = $2`, [merchant, id])).rows[0]);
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
      && previous.amount_cents === input.amount_cents && previous.tax_rate?.mode === input.tax_rate?.mode
      && previous.tax_rate?.basis_points === input.tax_rate?.basis_points
      ? { item: 'charge_id' in previous ? withQuoteTax(previous) : previous, created: false } : { error: 'conflict' as const };
    if (!(await client.query(`SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2
      AND anonymized_at IS NULL FOR SHARE`, [merchant, input.customer_id])).rowCount) {
      return { error: 'missing' as const };
    }
    const id = randomUUID();
    const extraColumn = resource === 'credit-notes' ? 'remaining_cents' : 'tax_rate';
    await client.query(`INSERT INTO ${table} (merchant_id, id, request_key, customer_id, description, amount_cents, ${extraColumn})
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [merchant, id, key, input.customer_id, input.description, input.amount_cents,
      resource === 'credit-notes' ? input.amount_cents : input.tax_rate ?? null]);
    const { rows: [row] } = await client.query<Quote | Credit>(
      `${select} WHERE ${alias}merchant_id = $1 AND ${alias}id = $2`, [merchant, id]);
    const item = 'charge_id' in row ? withQuoteTax(row) : row;
    const event = resource === 'quotes' ? 'quote.created' : 'credit_note.created';
    await audit(client, merchant, actor, event, id);
    await queueEvent(client, merchant, event, item, null);
    return { item, created: true };
  });
}

export function convertQuote(db: Pool, merchant: string, id: string, actor: Actor, authorize: Authorize, baseUrl: string, secret: Buffer) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows: [customer] } = await client.query<{ anonymized_at: Date | null }>(`
      SELECT c.anonymized_at FROM billing_quotes q JOIN customers c ON c.merchant_id = q.merchant_id AND c.id = q.customer_id
      WHERE q.merchant_id = $1 AND q.id = $2 FOR NO KEY UPDATE OF c`, [merchant, id]);
    if (!customer || customer.anonymized_at) return { error: 'missing' as const };
    const { rows: [quote] } = await client.query<Quote>(`SELECT ${fields}, charge_id, credit_cents, tax_rate FROM billing_quotes
      WHERE merchant_id = $1 AND id = $2 FOR UPDATE`, [merchant, id]);
    if (!quote) return { error: 'missing' as const };
    if (quote.charge_id) return { item: await readQuote(client, merchant, id), created: false };
    const { rows: credits } = await client.query<Pick<Credit, 'id' | 'remaining_cents'>>(`SELECT id, remaining_cents
      FROM credit_notes WHERE merchant_id = $1 AND customer_id = $2 AND remaining_cents > 0
      ORDER BY created_at, id FOR UPDATE`, [merchant, quote.customer_id]);
    const amounts = taxAmounts(quote.amount_cents, quote.tax_rate);
    let due = amounts.total_cents;
    const applied = [];
    for (const credit of credits) {
      if (!due) break;
      const amount = Math.min(due, credit.remaining_cents);
      applied.push({ id: credit.id, amount });
      due -= amount;
    }
    const charge = await createSandboxBillingCharge(client, baseUrl, merchant, quote.customer_id, due, secret, 'PIX', false, true);
    if (quote.tax_rate) await saveChargeTax(client, merchant, charge.id, 'BRL', amounts);
    for (const credit of charge.status === 'declined' ? [] : applied) {
      await client.query('UPDATE credit_notes SET remaining_cents = remaining_cents - $3 WHERE merchant_id = $1 AND id = $2',
        [merchant, credit.id, credit.amount]);
      await client.query(`INSERT INTO quote_credit_applications (merchant_id, quote_id, credit_note_id, amount_cents)
        VALUES ($1, $2, $3, $4)`, [merchant, id, credit.id, credit.amount]);
    }
    await client.query('UPDATE billing_quotes SET charge_id = $3, credit_cents = $4 WHERE merchant_id = $1 AND id = $2',
      [merchant, id, charge.id, charge.status === 'declined' ? 0 : amounts.total_cents - due]);
    const item = await readQuote(client, merchant, id);
    await audit(client, merchant, actor, 'quote.converted', id);
    await queueEvent(client, merchant, 'quote.converted', item, charge.id);
    return { item, created: true };
  });
}
