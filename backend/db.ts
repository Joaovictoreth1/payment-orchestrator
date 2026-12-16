import pg, { type Pool, type PoolClient } from 'pg';
import { migrations } from './schema.ts';

export function openDatabase(connectionString: string) {
  return new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 });
}

export async function transaction<T>(db: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let began = false;
  let discard = false;
  try {
    await client.query('BEGIN');
    began = true;
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    discard = !began;
    if (began) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function migrate(db: Pool) {
  await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(485712390)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY)');
    // Preview builds used 1016 for receipt limits; the catalog migration needs that version.
    await client.query(`
      DELETE FROM schema_migrations WHERE version = 1016
        AND to_regclass(format('%I.sandbox_receipt_limits', current_schema())) IS NOT NULL
        AND to_regclass(format('%I.sandbox_receipt_quota', current_schema())) IS NOT NULL
        AND to_regclass(format('%I.catalog_products', current_schema())) IS NULL`);
    const { rows } = await client.query<{ version: number }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map(({ version }) => version));
    for (const [index, migration] of migrations.entries()) {
      const { version, sql } = typeof migration === 'string' ? { version: index + 1, sql: migration } : migration;
      if (applied.has(version)) continue;
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
    }
  });
}
