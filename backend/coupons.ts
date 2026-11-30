import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export const couponFields = 'id, code, kind, value, periods, max_redemptions, redeemed, expires_at, archived_at, created_at';
export const couponCode = /^[A-Z0-9_-]{1,40}$/;
type CouponInput = { code: string; kind: 'fixed' | 'percent'; value: number; periods: number | null;
  max_redemptions: number | null; expires_at: Date | null };

export async function saveCoupon(db: Pool, merchant: string, input: CouponInput, id?: string) {
  const values = [merchant, input.code, input.kind, input.value, input.periods, input.max_redemptions, input.expires_at, id ?? randomUUID()];
  const { rows: [coupon] } = await db.query(id
    ? `UPDATE coupons SET code = $2, kind = $3, value = $4, periods = $5, max_redemptions = $6, expires_at = $7
       WHERE merchant_id = $1 AND id = $8 AND archived_at IS NULL RETURNING ${couponFields}`
    : `INSERT INTO coupons (merchant_id, code, kind, value, periods, max_redemptions, expires_at, id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (merchant_id, code) DO NOTHING RETURNING ${couponFields}`, values);
  return coupon;
}

export function discountedAmount(amount: number, period: number, kind: string | null, value: number | null, periods: number | null) {
  if (!kind || value === null || (periods !== null && period >= periods)) return amount;
  const discount = kind === 'percent' ? Math.floor(amount * value / 100) : value;
  return Math.max(0, amount - discount);
}
