import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { digest } from './auth.ts';
import { transaction } from './db.ts';
import type { TaxRate } from './tax.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type CatalogRow = {
  id: string;
  created_at: Date;
  archived_at: Date | null;
};
type Product = CatalogRow & { name: string; description: string };
export const catalogCurrencies = ['BRL', 'USD', 'EUR'] as const;
export type Currency = typeof catalogCurrencies[number];
type Price = CatalogRow & { product_id: string; amount_cents: number; currency: Currency; tax_rate: TaxRate | null };

export function isCatalogCurrency(value: unknown): value is Currency {
  return catalogCurrencies.some((currency) => currency === value);
}
type Resource = 'catalog-products' | 'catalog-prices';
type Authorize = (client: PoolClient) => Promise<void>;

const catalog = {
  'catalog-products': {
    table: 'catalog_products',
    fields: 'id, name, description, created_at, archived_at',
    event: 'catalog.product',
  },
  'catalog-prices': {
    table: 'catalog_prices',
    fields: 'id, product_id, amount_cents, currency, created_at, archived_at, tax_rate',
    event: 'catalog.price',
  },
} as const;

export function listCatalog(db: Pool, merchant: string, resource: Resource, limit: number, offset: number) {
  const { table, fields } = catalog[resource];
  return db.query<Product | Price>(`SELECT ${fields} FROM ${table}
    WHERE merchant_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [merchant, limit, offset]);
}

export async function readCatalog(db: Pool, merchant: string, resource: Resource, id: string) {
  const { table, fields } = catalog[resource];
  const { rows: [item] } = await db.query<Product | Price>(`SELECT ${fields} FROM ${table}
    WHERE merchant_id = $1 AND id = $2`, [merchant, id]);
  return item;
}

async function publish(client: PoolClient, merchant: string, resource: Resource, action: string, actor: Actor, item: Product | Price) {
  const event = `${catalog[resource].event}.${action}`;
  await audit(client, merchant, actor, event, item.id);
  await queueEvent(client, merchant, event, item, null);
}

async function create<T extends Product | Price>(db: Pool, merchant: string, resource: Resource, key: string,
  input: object, actor: Actor, authorize: Authorize, insert: (client: PoolClient) => Promise<T | undefined>) {
  const hash = digest(JSON.stringify(input));
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`catalog:${merchant}:${resource}:${key}`]);
    const { rows: [prior] } = await client.query<{ request_hash: string; response: T }>(
      'SELECT request_hash, response FROM catalog_requests WHERE merchant_id = $1 AND resource = $2 AND request_key = $3',
      [merchant, resource, key]);
    if (prior) {
      if (prior.request_hash !== hash) return { error: 'conflict' as const };
      return { item: prior.response, created: false };
    }
    const item = await insert(client);
    if (!item) return { error: 'missing' as const };
    await client.query('INSERT INTO catalog_requests (merchant_id, resource, request_key, request_hash, response) VALUES ($1, $2, $3, $4, $5)',
      [merchant, resource, key, hash, JSON.stringify(item)]);
    await publish(client, merchant, resource, 'created', actor, item);
    return { item, created: true };
  });
}

export function createProduct(db: Pool, merchant: string, key: string, input: Pick<Product, 'name' | 'description'>,
  actor: Actor, authorize: Authorize) {
  return create(db, merchant, 'catalog-products', key, input, actor, authorize, async (client) => {
    const { rows: [product] } = await client.query<Product>(`
      INSERT INTO catalog_products (id, merchant_id, name, description) VALUES ($1, $2, $3, $4)
      RETURNING ${catalog['catalog-products'].fields}`, [randomUUID(), merchant, input.name, input.description]);
    return product;
  });
}

export function createPrice(db: Pool, merchant: string, key: string, input: Pick<Price, 'product_id' | 'amount_cents' | 'currency'> & { tax_rate?: TaxRate },
  actor: Actor, authorize: Authorize) {
  return create(db, merchant, 'catalog-prices', key, input, actor, authorize, async (client) => {
    const { rowCount } = await client.query(`
      SELECT 1 FROM catalog_products WHERE merchant_id = $1 AND id = $2 AND archived_at IS NULL FOR SHARE`,
    [merchant, input.product_id]);
    if (!rowCount) return;
    const { rows: [price] } = await client.query<Price>(`
      INSERT INTO catalog_prices (id, merchant_id, product_id, amount_cents, currency, tax_rate) VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING ${catalog['catalog-prices'].fields}`, [randomUUID(), merchant, input.product_id, input.amount_cents, input.currency, input.tax_rate ?? null]);
    return price;
  });
}

export function archiveCatalog(db: Pool, merchant: string, resource: Resource, id: string, actor: Actor, authorize: Authorize) {
  const { table, fields } = catalog[resource];
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows: [item] } = await client.query<Product | Price>(`UPDATE ${table} SET archived_at = now()
      WHERE merchant_id = $1 AND id = $2 AND archived_at IS NULL RETURNING ${fields}`, [merchant, id]);
    if (item) {
      await publish(client, merchant, resource, 'archived', actor, item);
      return true;
    }
    return Boolean((await client.query(`SELECT 1 FROM ${table} WHERE merchant_id = $1 AND id = $2`, [merchant, id])).rowCount);
  });
}
