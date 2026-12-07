import type { Pool } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

type Clock = { frozen_at: Date | null; billing_at: Date };

export async function readClock(db: Pool, merchant: string) {
  return (await db.query<Clock>(`
    SELECT clock.frozen_at, COALESCE(clock.frozen_at, statement_timestamp()) AS billing_at
    FROM merchants m LEFT JOIN sandbox_test_clocks clock ON clock.merchant_id = m.id WHERE m.id = $1`, [merchant])).rows[0];
}

export function advanceClock(db: Pool, merchant: string, target: Date, actor: Actor) {
  return transaction(db, async (client) => {
    if (actor.kind === 'user' && !(await client.query(`
      SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE`,
    [merchant, actor.id])).rowCount) return { error: 'forbidden' as const };
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['test-clock:' + merchant]);
    const { rows: [now] } = await client.query<Clock>(`
      SELECT frozen_at, COALESCE(frozen_at, statement_timestamp()) AS billing_at
      FROM merchants LEFT JOIN sandbox_test_clocks ON merchant_id = merchants.id WHERE merchants.id = $1`, [merchant]);
    const shift = target.getTime() - now.billing_at.getTime();
    if (now.frozen_at && shift === 0) return { item: now };
    if (shift < 0 || shift > 366 * 86_400_000) return { error: 'range' as const };
    await client.query(`
      INSERT INTO sandbox_test_clocks (merchant_id, frozen_at) VALUES ($1, $2)
      ON CONFLICT (merchant_id) DO UPDATE SET frozen_at = EXCLUDED.frozen_at`, [merchant, target]);
    const item = { frozen_at: target, billing_at: target };
    await audit(client, merchant, actor, 'sandbox.clock_advanced', merchant);
    await queueEvent(client, merchant, 'sandbox.clock_advanced', { id: merchant, ...item }, null);
    return { item };
  });
}
