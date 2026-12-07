import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { digest } from './auth.ts';
import type { Currency } from './catalog.ts';
import { createSandboxBillingCharge, type Charge } from './charges.ts';
import { couponCode } from './coupons.ts';
import { transaction } from './db.ts';
import { brlCentsPerUnit, settlementAmount } from './ledger.ts';
import { checkPromotion, recordPromotion } from './promotions.ts';
import { sandboxCheckoutUrl } from './providers.ts';
import { saveChargeTax, taxAmounts, type TaxRate } from './tax.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type Item = { price_id: string; quantity: number };
type Line = Item & { name: string; unit_amount_cents: number; tax_rate?: TaxRate };
type Input = { method: 'CARD' | 'PIX'; line_items: Item[]; customer_id?: string; promotion_code?: string };
type Session = {
  id: string; charge_id: string; created_at: Date; line_items: Line[];
  method: Input['method']; status: Charge['status']; amount_cents: number; request_hash: string;
  currency: Currency; brl_cents_per_unit: number; settlement_currency: Currency;
  customer_id: string | null; promotion_code: string | null; discount_cents: number;
  recovery_opted_in_at: Date | null;
};

export function checkoutInput(data: Record<string, unknown>): Input | undefined {
  if (data.method !== 'CARD' && data.method !== 'PIX') return;
  const items = data.line_items;
  if (!Array.isArray(items) || !items.length || items.length > 20) return;
  const lines: Item[] = [];
  const seen = new Set<string>();
  for (const item of items as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 2
      || !('price_id' in item) || !('quantity' in item)) return;
    const { price_id: price, quantity } = item;
    if (typeof price !== 'string' || !uuid.test(price) || typeof quantity !== 'number'
      || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) return;
    const priceId = price.toLowerCase();
    if (seen.has(priceId)) return;
    seen.add(priceId);
    lines.push({ price_id: priceId, quantity });
  }
  const customer = data.customer_id;
  const code = typeof data.promotion_code === 'string' ? data.promotion_code.trim().toUpperCase() : data.promotion_code;
  if (customer !== undefined && (typeof customer !== 'string' || !uuid.test(customer))) return;
  if (code !== undefined && (!customer || typeof code !== 'string' || !couponCode.test(code))) return;
  return { method: data.method, line_items: lines,
    ...(customer ? { customer_id: customer.toLowerCase() } : {}), ...(code ? { promotion_code: code } : {}) };
}

const select = `SELECT s.id, s.charge_id, s.created_at, s.line_items, s.request_hash, s.currency,
  s.brl_cents_per_unit, c.status, c.method, c.amount_cents, m.settlement_currency,
  c.customer_id, s.promotion_code, s.discount_cents, r.opted_in_at AS recovery_opted_in_at
  FROM checkout_sessions s JOIN charges c ON c.id = s.charge_id AND c.merchant_id = s.merchant_id
  JOIN merchants m ON m.id = s.merchant_id
  LEFT JOIN checkout_recovery r ON (r.merchant_id, r.charge_id) = (s.merchant_id, s.charge_id)`;

export function checkoutResponse(row: Session, baseUrl: string, secret: Buffer, showUrl: boolean) {
  const { id, charge_id, created_at, line_items, method, status, currency, brl_cents_per_unit, settlement_currency } = row;
  const { total_cents: amount_cents, tax_cents } = cartTax(line_items);
  return { id, charge_id, created_at, line_items, method, status, amount_cents: amount_cents - row.discount_cents, currency,
    ...(row.customer_id ? { customer_id: row.customer_id } : {}),
    ...(row.recovery_opted_in_at ? { recovery_opted_in_at: row.recovery_opted_in_at } : {}),
    ...(row.promotion_code ? { promotion_code: row.promotion_code, discount_cents: row.discount_cents } : {}),
    ...(line_items.some((line) => line.tax_rate) ? { tax_cents } : {}),
    settlement_currency, settlement_amount_cents: settlementAmount(row.amount_cents, settlement_currency), brl_cents_per_unit,
    checkout_url: showUrl && status === 'pending' ? sandboxCheckoutUrl(baseUrl, charge_id, secret) : null };
}

export function cartTax(lines: Line[]) {
  return lines.reduce((sum, line) => {
    const amounts = taxAmounts(line.quantity * line.unit_amount_cents, line.tax_rate);
    return { net_cents: sum.net_cents + amounts.net_cents, tax_cents: sum.tax_cents + amounts.tax_cents,
      total_cents: sum.total_cents + amounts.total_cents };
  }, taxAmounts(0));
}

export function listCheckoutSessions(db: Pool, merchant: string, limit: number, offset: number) {
  return db.query<Session>(`${select} WHERE s.merchant_id = $1 ORDER BY s.created_at DESC, s.id DESC LIMIT $2 OFFSET $3`,
    [merchant, limit, offset]);
}

export async function readCheckoutSession(db: Pool, merchant: string, id: string) {
  return (await db.query<Session>(`${select} WHERE s.merchant_id = $1 AND s.id = $2`, [merchant, id])).rows[0];
}

export async function checkoutCart(db: Pool, merchant: string, charge: string) {
  return (await db.query<Pick<Session, 'line_items' | 'currency' | 'discount_cents' | 'promotion_code'>>(
    'SELECT line_items, currency, discount_cents, promotion_code FROM checkout_sessions WHERE merchant_id = $1 AND charge_id = $2', [merchant, charge])).rows[0];
}

export function createCheckoutSession(db: Pool, merchant: string, key: string, input: Input, baseUrl: string, secret: Buffer,
  actor: Actor, authorize: (client: PoolClient) => Promise<void>) {
  return transaction(db, async (client) => {
    await authorize(client);
    return createCheckoutInTransaction(client, merchant, key, input, baseUrl, secret, actor);
  });
}

export async function createCheckoutInTransaction(client: PoolClient, merchant: string, key: string, input: Input, baseUrl: string,
  secret: Buffer, actor: Actor) {
  const hash = digest(JSON.stringify(input));
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`checkout:${merchant}:${key}`]);
  const { rows: [prior] } = await client.query<Session>(`${select} WHERE s.merchant_id = $1 AND s.request_key = $2`, [merchant, key]);
  if (prior) return prior.request_hash !== hash ? { error: 'conflict' as const } : { session: prior, created: false };
  const { rows: prices } = await client.query<{ id: string; name: string; amount_cents: number; currency: Currency; tax_rate: TaxRate | null }>(`
    SELECT p.id, products.name, p.amount_cents, p.currency, p.tax_rate FROM catalog_prices p
    JOIN catalog_products products ON products.merchant_id = p.merchant_id AND products.id = p.product_id
    WHERE p.merchant_id = $1 AND p.id = ANY($2::uuid[]) AND p.archived_at IS NULL
    AND products.archived_at IS NULL FOR SHARE OF p, products`, [merchant, input.line_items.map(({ price_id }) => price_id)]);
  if (prices.length !== input.line_items.length) return { error: 'price' as const };
  const currency = prices[0].currency;
  if (prices.some((price) => price.currency !== currency)) return { error: 'currency' as const };
  if (currency !== 'BRL' && input.method === 'PIX') return { error: 'pixCurrency' as const };
  const byId = new Map(prices.map((price) => [price.id, price]));
  const lines = input.line_items.map((item) => {
    const price = byId.get(item.price_id)!;
    return { ...item, name: price.name, unit_amount_cents: price.amount_cents, ...(price.tax_rate ? { tax_rate: price.tax_rate } : {}) };
  });
  const amounts = cartTax(lines);
  const customer = input.customer_id;
  const code = input.promotion_code;
  if (customer && !(await client.query('SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2 AND anonymized_at IS NULL FOR SHARE',
    [merchant, customer])).rowCount) return { error: 'customer' as const };
  const promotion = code && customer ? await checkPromotion(client, merchant, code, customer, currency, amounts.total_cents) : undefined;
  if (code && !promotion) return { error: 'promotion' as const };
  const discount = promotion?.discount ?? 0;
  const rate = brlCentsPerUnit[currency];
  const settlement = Math.floor(((amounts.total_cents - discount) * rate + 50) / 100);
  if (settlement > 100_000_000) return { error: 'amount' as const };
  await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
  const charge = await createSandboxBillingCharge(client, baseUrl, merchant, customer ?? null, settlement, secret, input.method, false, settlement === 0);
  if (promotion && customer && charge.status !== 'declined') await recordPromotion(client, merchant, customer, charge.id, promotion);
  if (lines.some((line) => line.tax_rate)) await saveChargeTax(client, merchant, charge.id, currency, amounts);
  const id = randomUUID();
  await client.query(`INSERT INTO checkout_sessions (id, merchant_id, charge_id, request_key, request_hash, line_items, currency, brl_cents_per_unit,
    promotion_code, discount_cents) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
  [id, merchant, charge.id, key, hash, JSON.stringify(lines), currency, rate, code ?? null, discount]);
  const { rows: [session] } = await client.query<Session>(`${select} WHERE s.merchant_id = $1 AND s.id = $2`, [merchant, id]);
  await audit(client, merchant, actor, 'checkout.session.created', id);
  await queueEvent(client, merchant, 'checkout.session.created', checkoutResponse(session, baseUrl, secret, false), charge.id);
  return { session, created: true };
}
