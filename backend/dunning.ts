import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

export const maxDunningRetries = 10;
export const maxDunningHours = 720;
export const defaultDunning = { retry_hours: [24, 48, 48], grace_hours: 48 };
type Dunning = typeof defaultDunning;

export function parseDunning({ retry_hours, grace_hours }: Record<string, unknown>): Dunning | undefined {
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= maxDunningHours;
  if (Array.isArray(retry_hours) && retry_hours.length <= maxDunningRetries && retry_hours.every(valid) && valid(grace_hours))
    return { retry_hours, grace_hours };
}

export async function readDunning(db: Pool | PoolClient, merchant: string) {
  return (await db.query<Dunning>('SELECT retry_hours, grace_hours FROM merchant_dunning WHERE merchant_id = $1', [merchant])).rows[0] ?? defaultDunning;
}

export function saveDunning(db: Pool, merchant: string, actor: Actor, input: Dunning) {
  return transaction(db, async (client) => {
    if (actor.kind === 'user' && !(await client.query(
      "SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE", [merchant, actor.id])).rowCount) return;
    const change = await client.query(`
      INSERT INTO merchant_dunning (merchant_id, retry_hours, grace_hours) VALUES ($1, $2, $3)
      ON CONFLICT (merchant_id) DO UPDATE SET retry_hours = EXCLUDED.retry_hours, grace_hours = EXCLUDED.grace_hours
      WHERE (merchant_dunning.retry_hours, merchant_dunning.grace_hours) IS DISTINCT FROM (EXCLUDED.retry_hours, EXCLUDED.grace_hours)`,
    [merchant, input.retry_hours, input.grace_hours]);
    if (change.rowCount) await audit(client, merchant, actor, 'subscription.dunning_settings_updated', merchant);
    return input;
  });
}
