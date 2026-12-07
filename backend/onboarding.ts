import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

export const onboardingSteps = ['business_profile', 'test_identity', 'sandbox_terms'] as const;
type Step = typeof onboardingSteps[number];
export const onboardingLimits = {
  unverified: { payout_cents: 100_000, daily_payout_cents: 250_000 },
  verified: { payout_cents: 100_000_000, daily_payout_cents: 200_000_000 },
};

type Onboarding = { completed_steps: Step[]; status: 'draft' | 'verified'; verified_at: Date | null };
const fields = "completed_steps, CASE WHEN verified_at IS NULL THEN 'draft' ELSE 'verified' END AS status, verified_at";
const draft: Onboarding = { completed_steps: [], status: 'draft', verified_at: null };

export async function readOnboarding(db: Pool | PoolClient, merchant: string) {
  const { rows: [row = draft] } = await db.query<Onboarding>(
    `SELECT ${fields} FROM sandbox_onboarding WHERE merchant_id = $1`, [merchant]);
  return { ...row, limits: onboardingLimits[row.status === 'verified' ? 'verified' : 'unverified'] };
}

export function changeOnboarding(db: Pool, merchant: string, actor: Actor, steps: Step[] | null) {
  return transaction(db, async (client) => {
    if (actor.kind !== 'user' || !(await client.query(`SELECT 1 FROM merchant_members
      WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE`, [merchant, actor.id])).rowCount) {
      return { error: 'forbidden' as const };
    }
    await client.query('SELECT lock_sandbox_balance($1)', [merchant]);
    const current = await readOnboarding(client, merchant);
    if (!steps) {
      if (current.status === 'verified') return { item: current };
      if (current.completed_steps.length !== onboardingSteps.length) return { error: 'incomplete' as const };
      await client.query('UPDATE sandbox_onboarding SET verified_at = clock_timestamp() WHERE merchant_id = $1', [merchant]);
      const item = await readOnboarding(client, merchant);
      await audit(client, merchant, actor, 'sandbox.onboarding_verified', merchant);
      await queueEvent(client, merchant, 'sandbox.onboarding_verified', { id: merchant, verified_at: item.verified_at }, null);
      return { item };
    }
    if (current.completed_steps.join() === steps.join()) return { item: current };
    if (current.status === 'verified') return { error: 'verified' as const };
    await client.query(`INSERT INTO sandbox_onboarding (merchant_id, completed_steps) VALUES ($1, $2)
      ON CONFLICT (merchant_id) DO UPDATE SET completed_steps = excluded.completed_steps`, [merchant, steps]);
    await audit(client, merchant, actor, 'sandbox.onboarding_updated', merchant);
    return { item: await readOnboarding(client, merchant) };
  });
}

export async function payoutLimitRemaining(client: PoolClient, merchant: string) {
  const { limits } = await readOnboarding(client, merchant);
  const { rows: [{ total }] } = await client.query<{ total: string }>(`SELECT COALESCE(sum(amount_cents), 0)::text AS total FROM payouts
    WHERE merchant_id = $1 AND created_at >= (date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`, [merchant]);
  const daily = BigInt(limits.daily_payout_cents) - BigInt(total);
  const single = BigInt(limits.payout_cents);
  return daily < single ? daily : single;
}
