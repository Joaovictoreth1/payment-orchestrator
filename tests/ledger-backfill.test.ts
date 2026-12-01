import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { signup } from '../backend/auth.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { statement } from '../backend/ledger.ts';
import { migrations } from '../backend/schema.ts';

const connection = process.env.TEST_DATABASE_URL;

async function beforeLedger(t: TestContext) {
  const schema = 'ledger_backfill_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await db.query('CREATE TABLE schema_migrations (version integer PRIMARY KEY)');
  for (const [i, migration] of migrations.entries()) {
    const { version, sql } = typeof migration === 'string' ? { version: i + 1, sql: migration } : migration;
    if (version >= 1001) break;
    await db.query(sql);
    await db.query('INSERT INTO schema_migrations VALUES ($1)', [version]);
  }
  return { db, merchant: (await signup(db, 'backfill@example.test', 'sandbox-password-123'))! };
}

test('latest statement page keeps newer captures ahead of older backfilled refunds', { skip: !connection }, async (t) => {
  const { db, merchant } = await beforeLedger(t);
  const older = randomUUID();
  const newer = randomUUID();
  await db.query(`
    INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status, created_at, updated_at, refunded_cents)
    VALUES ($1, $3, 1000, 'PIX', 'sandbox', 'charge', 'refunded', '2024-01-01 UTC', '2024-02-01 UTC', 1000),
           ($2, $3, 1200, 'PIX', 'sandbox', 'charge', 'approved', '2024-03-01 UTC', '2024-03-01 UTC', 0)`,
  [older, newer, merchant]);
  await db.query(`
    INSERT INTO refunds (id, merchant_id, charge_id, idempotency_key, amount_cents, status, created_at)
    SELECT gen_random_uuid(), $1, $2, 'refund-' || n, 1, 'approved', '2024-02-01 UTC'
    FROM generate_series(1, 1000) n`, [merchant, older]);
  await migrate(db);
  const page = await statement(db, merchant, 1000, 0);
  assert.equal(page.rows.length, 1000);
  assert.equal(page.rows[0].source_id, newer);
  const rest = await statement(db, merchant, 1000, 1000);
  assert.equal(rest.rows.length, 2);
  assert.equal(new Set([...page.rows, ...rest.rows].map((row) => row.id)).size, 1002);
});
