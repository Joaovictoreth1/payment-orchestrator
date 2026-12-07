import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { digest } from './auth.ts';
import { checkoutInput, createCheckoutInTransaction } from './checkout-sessions.ts';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Cart = NonNullable<ReturnType<typeof checkoutInput>>;
type Link = { id: string; name: string; method: Cart['method']; line_items: Cart['line_items']; remaining: number;
  inventory_limit: number; created_at: Date; archived_at: Date | null };
type Authorize = (client: PoolClient) => Promise<void>;
const fields = 'id, name, method, line_items, inventory_limit, remaining, created_at, archived_at';
const sign = (id: string, secret: Buffer) => createHmac('sha256', secret).update('catalog-link:v1:' + id).digest('base64url');

export function catalogLinkResponse(item: Link, baseUrl: string, secret: Buffer, share: boolean) {
  const { id, name, method, line_items, inventory_limit, remaining, created_at, archived_at } = item;
  return { id, name, method, line_items, inventory_limit, remaining, created_at, archived_at,
    url: share && !archived_at ? `${baseUrl}/catalog-pay/${id}.${sign(id, secret)}` : null };
}

export function validCatalogLink(id: string, signature: string, secret: Buffer) {
  return /^[\w-]{43}$/.test(signature) && timingSafeEqual(Buffer.from(signature), Buffer.from(sign(id, secret)));
}

export function listCatalogLinks(db: Pool, merchant: string, limit: number, offset: number) {
  return db.query<Link>(`SELECT ${fields} FROM catalog_payment_links WHERE merchant_id = $1
    ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [merchant, limit, offset]);
}

export async function publicCatalogLink(db: Pool, id: string) {
  return (await db.query<Link>(`SELECT ${fields} FROM catalog_payment_links WHERE id = $1 AND archived_at IS NULL`, [id])).rows[0];
}

export function createCatalogLink(db: Pool, merchant: string, key: string, input: Cart & { name: string; inventory_limit: number },
  actor: Actor, authorize: Authorize) {
  const hash = digest(JSON.stringify(input));
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`catalog-link:${merchant}:${key}`]);
    const { rows: [prior] } = await client.query<Link & { request_hash: string }>(
      `SELECT ${fields}, request_hash FROM catalog_payment_links WHERE merchant_id = $1 AND request_key = $2`, [merchant, key]);
    if (prior) return prior.request_hash === hash ? { item: prior, created: false } : { error: 'conflict' as const };
    const { rows: prices } = await client.query<{ currency: string }>(`
      SELECT p.currency FROM catalog_prices p JOIN catalog_products product
        ON product.merchant_id = p.merchant_id AND product.id = p.product_id
      WHERE p.merchant_id = $1 AND p.id = ANY($2::uuid[]) AND p.archived_at IS NULL AND product.archived_at IS NULL
      FOR SHARE OF p, product`, [merchant, input.line_items.map((line) => line.price_id)]);
    if (prices.length !== input.line_items.length) return { error: 'price' as const };
    if (prices.some((row) => row.currency !== prices[0].currency) || (input.method === 'PIX' && prices[0].currency !== 'BRL')) {
      return { error: 'currency' as const };
    }
    const { rows: [item] } = await client.query<Link>(`
      INSERT INTO catalog_payment_links (id, merchant_id, name, method, line_items, inventory_limit, remaining, request_key, request_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8) RETURNING ${fields}`,
    [randomUUID(), merchant, input.name, input.method, JSON.stringify(input.line_items), input.inventory_limit, key, hash]);
    await audit(client, merchant, actor, 'catalog.payment_link.created', item.id);
    await queueEvent(client, merchant, 'catalog.payment_link.created', item, null);
    return { created: true, item };
  });
}

export function archiveCatalogLink(db: Pool, merchant: string, id: string, actor: Actor, authorize: Authorize) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows: [item] } = await client.query<Link>(`UPDATE catalog_payment_links SET archived_at = clock_timestamp()
      WHERE merchant_id = $1 AND id = $2 AND archived_at IS NULL RETURNING ${fields}`, [merchant, id]);
    if (!item) return Boolean((await client.query('SELECT 1 FROM catalog_payment_links WHERE merchant_id = $1 AND id = $2',
      [merchant, id])).rowCount);
    await audit(client, merchant, actor, 'catalog.payment_link.archived', id);
    await queueEvent(client, merchant, 'catalog.payment_link.archived', item, null);
    return true;
  });
}

export function redeemCatalogLink(db: Pool, id: string, attempt: string, baseUrl: string, secret: Buffer) {
  return transaction(db, async (client) => {
    const { rows: [link] } = await client.query<Link & { merchant_id: string }>(`
      SELECT ${fields}, merchant_id FROM catalog_payment_links WHERE id = $1 FOR UPDATE`, [id]);
    if (!link) return { error: 'missing' as const };
    const merchant = link.merchant_id;
    const { rows: [prior] } = await client.query<{ charge_id: string }>(`SELECT charge_id FROM catalog_link_reservations
      WHERE merchant_id = $1 AND link_id = $2 AND request_key = $3`, [merchant, id, attempt]);
    if (prior) return { charge: prior.charge_id };
    if (link.archived_at) return { error: 'missing' as const };
    if (link.remaining === 0) return { error: 'soldOut' as const };
    const result = await createCheckoutInTransaction(client, merchant, randomUUID(), { method: link.method, line_items: link.line_items },
      baseUrl, secret, { kind: 'system', id: merchant, ip: null });
    if (result.error) return { error: 'unavailable' as const };
    if (result.session.status === 'declined') return { error: 'unavailable' as const };
    await client.query('UPDATE catalog_payment_links SET remaining = remaining - 1 WHERE merchant_id = $1 AND id = $2', [merchant, id]);
    await client.query(`INSERT INTO catalog_link_reservations (merchant_id, link_id, charge_id, request_key) VALUES ($1,$2,$3,$4)`,
      [merchant, id, result.session.charge_id, attempt]);
    return { charge: result.session.charge_id };
  });
}
