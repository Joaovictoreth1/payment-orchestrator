import type { PoolClient } from 'pg';
import type { Currency } from './catalog.ts';

export type TaxRate = { mode: 'inclusive' | 'exclusive'; basis_points: number };

export function isTaxRate(value: unknown): value is TaxRate {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2
    || !('mode' in value) || !('basis_points' in value)) return false;
  return (value.mode === 'inclusive' || value.mode === 'exclusive')
    && typeof value.basis_points === 'number' && Number.isInteger(value.basis_points)
    && value.basis_points >= 1 && value.basis_points <= 10000;
}

export function taxAmounts(amount: number, rate?: TaxRate | null) {
  if (!rate) return { net_cents: amount, tax_cents: 0, total_cents: amount };
  const divisor = rate.mode === 'inclusive' ? 10000 + rate.basis_points : 10000;
  const tax = Math.floor((amount * rate.basis_points + divisor / 2) / divisor);
  return rate.mode === 'inclusive' ? { net_cents: amount - tax, tax_cents: tax, total_cents: amount }
    : { net_cents: amount, tax_cents: tax, total_cents: amount + tax };
}

export function saveChargeTax(client: PoolClient, merchant: string, charge: string, currency: Currency,
  amounts: ReturnType<typeof taxAmounts>) {
  return client.query(`INSERT INTO charge_tax (merchant_id, charge_id, currency, net_cents, tax_cents)
    VALUES ($1, $2, $3, $4, $5)`, [merchant, charge, currency, amounts.net_cents, amounts.tax_cents]);
}
