import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { discountedAmount } from './coupons.ts';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

const fields = 'id, coupon_id, code, per_customer_limit, created_at, archived_at';
type Promotion = { id: string; coupon_id: string; code: string; per_customer_limit: number; created_at: Date; archived_at: Date | null };
type Input = Pick<Promotion, 'coupon_id' | 'code' | 'per_customer_limit'>;
type Authorize = (client: PoolClient) => Promise<void>;

export function promotions(db: Pool, merchant: string, limit: number, offset: number) {
  return db.query<Promotion>(`SELECT ${fields} FROM promotion_codes WHERE merchant_id = $1
    ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [merchant, limit, offset]);
}

export function createPromotion(db: Pool, merchant: string, input: Input, key: string, actor: Actor, authorize: Authorize) {
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`promotion:${merchant}:${key}`]);
    const { rows: [prior] } = await client.query<Promotion>(`SELECT ${fields} FROM promotion_codes WHERE merchant_id = $1 AND request_key = $2`,
      [merchant, key]);
    if (prior) return prior.code === input.code && prior.coupon_id === input.coupon_id && prior.per_customer_limit === input.per_customer_limit
      ? { item: prior, created: false } : { error: 'conflict' as const };
    if (!(await client.query('SELECT 1 FROM coupons WHERE merchant_id = $1 AND id = $2 AND archived_at IS NULL FOR SHARE',
      [merchant, input.coupon_id])).rowCount) return { error: 'missing' as const };
    const { rows: [item] } = await client.query<Promotion>(`
      INSERT INTO promotion_codes (id, merchant_id, coupon_id, code, per_customer_limit, request_key)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (merchant_id, code) DO NOTHING RETURNING ${fields}`,
    [randomUUID(), merchant, input.coupon_id, input.code, input.per_customer_limit, key]);
    if (!item) return { error: 'conflict' as const };
    await audit(client, merchant, actor, 'promotion.created', item.id);
    return { item, created: true };
  });
}

export function archivePromotion(db: Pool, merchant: string, id: string, actor: Actor, authorize: Authorize) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rowCount } = await client.query(`UPDATE promotion_codes SET archived_at = COALESCE(archived_at, now())
      WHERE merchant_id = $1 AND id = $2 AND archived_at IS NULL`, [merchant, id]);
    if (rowCount) await audit(client, merchant, actor, 'promotion.archived', id);
    return Boolean(rowCount);
  });
}

export async function checkPromotion(client: PoolClient, merchant: string, code: string, customer: string, currency: string, gross: number) {
  const { rows: [promo] } = await client.query<Promotion & { kind: string; value: number }>(`
    SELECT p.id, p.coupon_id, p.per_customer_limit, c.kind, c.value
    FROM promotion_codes p JOIN coupons c ON c.merchant_id = p.merchant_id AND c.id = p.coupon_id
    WHERE p.merchant_id = $1 AND p.code = $2 AND p.archived_at IS NULL AND c.archived_at IS NULL
      AND (c.expires_at IS NULL OR c.expires_at > now()) AND (c.max_redemptions IS NULL OR c.redeemed < c.max_redemptions)
    FOR UPDATE OF p, c`, [merchant, code]);
  if (!promo || (promo.kind === 'fixed' && currency !== 'BRL')) return;
  const { rows: [{ used }] } = await client.query<{ used: string }>(`SELECT count(*) AS used FROM promotion_redemptions
    WHERE merchant_id = $1 AND promotion_id = $2 AND customer_id = $3 AND released_at IS NULL`, [merchant, promo.id, customer]);
  if (Number(used) >= promo.per_customer_limit) return;
  return { id: promo.id, coupon: promo.coupon_id, discount: gross - discountedAmount(gross, 0, promo.kind, promo.value, null) };
}

export async function recordPromotion(client: PoolClient, merchant: string, customer: string, charge: string,
  promo: NonNullable<Awaited<ReturnType<typeof checkPromotion>>>) {
  await client.query('UPDATE coupons SET redeemed = redeemed + 1 WHERE merchant_id = $1 AND id = $2', [merchant, promo.coupon]);
  await client.query(`INSERT INTO promotion_redemptions (merchant_id, promotion_id, customer_id, charge_id)
    VALUES ($1, $2, $3, $4)`, [merchant, promo.id, customer, charge]);
}
