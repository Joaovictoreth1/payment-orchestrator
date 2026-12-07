import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

const scheduleFields = 'id, name, method, cadence, next_at, disabled_at';
const exportFields = 'id, schedule_id, scheduled_at, row_count, truncated';

export function listSchedules(db: Pool, merchant: string) {
  return db.query(`SELECT ${scheduleFields} FROM csv_schedules WHERE merchant_id = $1 ORDER BY disabled_at NULLS FIRST, name, id`, [merchant]);
}

export async function createSchedule(client: PoolClient, merchant: string, key: string, name: string, method: string | null,
  cadence: 'daily' | 'weekly', actor: Actor) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('csv-schedule:' || $1, 0))", [merchant]);
  const { rows: [prior] } = await client.query(`SELECT ${scheduleFields} FROM csv_schedules WHERE merchant_id = $1 AND request_key = $2`,
    [merchant, key]);
  if (prior) return prior.name === name && prior.method === method && prior.cadence === cadence
    ? { schedule: prior, created: false } : { error: 'conflict' as const };
  const { rows: [schedule] } = await client.query(`
    INSERT INTO csv_schedules (merchant_id, id, name, method, cadence, request_key, next_at)
    SELECT $1, $2, $3, $4, $5, $6,
      (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC'
    WHERE (SELECT count(*) FROM csv_schedules WHERE merchant_id = $1) < 100
    RETURNING ${scheduleFields}`, [merchant, randomUUID(), name, method, cadence, key]);
  if (schedule) await audit(client, merchant, actor, 'csv.schedule.created', schedule.id);
  return { schedule, created: true };
}

export async function disableSchedule(client: PoolClient, merchant: string, id: string, actor: Actor) {
  const result = await client.query('UPDATE csv_schedules SET disabled_at = now() WHERE merchant_id = $1 AND id = $2 AND disabled_at IS NULL',
    [merchant, id]);
  if (result.rowCount) {
    await audit(client, merchant, actor, 'csv.schedule.disabled', id);
    return true;
  }
  return Boolean((await client.query('SELECT 1 FROM csv_schedules WHERE merchant_id = $1 AND id = $2', [merchant, id])).rowCount);
}

export function listExports(db: Pool, merchant: string, limit: number, offset: number) {
  return db.query(`SELECT ${exportFields} FROM csv_exports WHERE merchant_id = $1
    ORDER BY scheduled_at DESC, id DESC LIMIT $2 OFFSET $3`, [merchant, limit, offset]);
}

export async function downloadExport(db: Pool, merchant: string, id: string) {
  return (await db.query<{ content: string }>('SELECT content FROM csv_exports WHERE merchant_id = $1 AND id = $2', [merchant, id])).rows[0];
}

export function runCsvExport(db: Pool) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ id: string; merchant_id: string; method: string | null; next_at: Date; since: Date }>(`
      SELECT id, merchant_id, method, next_at, next_at -
        CASE WHEN cadence = 'daily' THEN interval '24 hours' ELSE interval '168 hours' END AS since
      FROM csv_schedules WHERE disabled_at IS NULL AND next_at <= now()
      ORDER BY next_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!job) return false;
    const { rows } = await client.query<{ id: string; method: string; status: string; amount_cents: number; created_at: Date }>(`
      SELECT id, method, status, amount_cents, created_at FROM charges
      WHERE merchant_id = $1 AND provider = 'sandbox' AND created_at >= $2 AND created_at < $3
        AND ($4::text IS NULL OR method = $4)
      ORDER BY created_at DESC, id DESC LIMIT 10001`, [job.merchant_id, job.since, job.next_at, job.method]);
    const content = ['id,method,status,amount_cents,created_at',
      ...rows.slice(0, 10000).map((row) => [row.id, row.method, row.status, row.amount_cents, row.created_at.toISOString()].join(','))].join('\r\n') + '\r\n';
    await client.query(`INSERT INTO csv_exports (merchant_id, schedule_id, id, scheduled_at, row_count, truncated, content)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [job.merchant_id, job.id, randomUUID(), job.next_at, Math.min(rows.length, 10000), rows.length > 10000, content]);
    await client.query(`UPDATE csv_schedules SET next_at = next_at +
      CASE WHEN cadence = 'daily' THEN interval '24 hours' ELSE interval '168 hours' END
      WHERE merchant_id = $1 AND id = $2`, [job.merchant_id, job.id]);
    return true;
  });
}
