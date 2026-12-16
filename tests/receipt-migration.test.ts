import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { migrate, openDatabase, transaction } from '../backend/db.ts';
import { migrations } from '../backend/schema.ts';

const connection = process.env.TEST_DATABASE_URL;

async function mainSchema(t: TestContext) {
  const schema = 'receipt_migration_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await transaction(db, async (client) => {
    await client.query('CREATE TABLE schema_migrations (version integer PRIMARY KEY)');
    for (const [index, migration] of migrations.entries()) {
      const { version, sql } = typeof migration === 'string' ? { version: index + 1, sql: migration } : migration;
      if (version === 1057) break;
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations VALUES ($1)', [version]);
    }
  });
  return db;
}

const receiptSql = migrations.find((entry) => typeof entry !== 'string' && entry.version === 1057);
assert(receiptSql && typeof receiptSql !== 'string');

test('receipt migration rolls back failed application and can be applied and replayed on main', { skip: !connection }, async (t) => {
  const db = await mainSchema(t);
  await db.query('ALTER TABLE schema_migrations ADD CONSTRAINT reject_receipt_migration CHECK (version <> 1057)');
  await assert.rejects(migrate(db), /reject_receipt_migration/);
  const { rows: [rolledBack] } = await db.query(`SELECT to_regclass('sandbox_receipt_limits') AS limits,
    to_regclass('sandbox_receipt_quota') AS quota,
    EXISTS (SELECT FROM schema_migrations WHERE version = 1057) AS applied`);
  assert.deepEqual(rolledBack, { limits: null, quota: null, applied: false });
  await db.query('ALTER TABLE schema_migrations DROP CONSTRAINT reject_receipt_migration');
  await migrate(db);
  await db.query(receiptSql.sql);
  await migrate(db);
  assert.deepEqual((await db.query('SELECT per_account, per_recipient FROM sandbox_receipt_limits')).rows,
    [{ per_account: 30, per_recipient: 3 }]);
  assert.equal((await db.query('SELECT FROM schema_migrations WHERE version = 1057')).rowCount, 1);
});

test('legacy receipt 1016 is retired without resetting quotas or removing a catalog 1016', { skip: !connection }, async (t) => {
  const db = await mainSchema(t);
  const merchant = randomUUID();
  await db.query(receiptSql.sql);
  await db.query('INSERT INTO schema_migrations VALUES (1016)');
  await db.query('UPDATE sandbox_receipt_limits SET per_account = 17, per_recipient = 5');
  await db.query("INSERT INTO merchants (id, email) VALUES ($1, 'receipt-migration@example.test')", [merchant]);
  await db.query('INSERT INTO sandbox_receipt_quota (merchant_id, recipient_hash) VALUES ($1, $2)', [merchant, 'legacy-quota']);
  await migrate(db);
  assert.deepEqual((await db.query('SELECT version FROM schema_migrations WHERE version IN (1016, 1057) ORDER BY version')).rows,
    [{ version: 1057 }]);
  assert.deepEqual((await db.query('SELECT per_account, per_recipient FROM sandbox_receipt_limits')).rows,
    [{ per_account: 17, per_recipient: 5 }]);
  assert.deepEqual((await db.query('SELECT merchant_id, recipient_hash FROM sandbox_receipt_quota')).rows,
    [{ merchant_id: merchant, recipient_hash: 'legacy-quota' }]);

  await db.query('CREATE TABLE catalog_products (id uuid PRIMARY KEY); INSERT INTO schema_migrations VALUES (1016)');
  await migrate(db);
  assert.equal((await db.query('SELECT FROM schema_migrations WHERE version = 1016')).rowCount, 1);
});
