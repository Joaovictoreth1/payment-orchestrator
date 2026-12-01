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

test('backfilled captures and invoices use approval events rather than refund timestamps', { skip: !connection }, async (t) => {
  const { db, merchant } = await beforeLedger(t);
  const pix = randomUUID();
  const card = randomUUID();
  const unknown = randomUUID();
  await db.query(`
    INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status, created_at, updated_at, refunded_cents)
    VALUES ($1, $4, 1000, 'PIX', 'sandbox', 'charge', 'partially_refunded', '2024-01-01 UTC', '2024-03-01 UTC', 100),
           ($2, $4, 1000, 'CARD', 'mercado_pago', 'charge', 'refunded', '2024-01-01 UTC', '2024-03-01 UTC', 1000),
           ($3, $4, 1000, 'PIX', 'sandbox', 'charge', 'refunded', '2024-01-01 UTC', '2024-03-01 UTC', 1000)`,
  [pix, card, unknown, merchant]);
  await db.query(`
    INSERT INTO charge_events (merchant_id, charge_id, type, data, created_at)
    VALUES ($3, $1, 'paid', '{}', '2024-02-01 UTC'), ($3, $2, 'approved', '{}', '2024-02-02 UTC'),
           ($3, $1, 'refunded', '{}', '2024-03-01 UTC')`, [pix, card, merchant]);
  await db.query(`
    INSERT INTO refunds (id, merchant_id, charge_id, idempotency_key, amount_cents, status, created_at)
    VALUES (gen_random_uuid(), $1, $2, 'refund', 100, 'approved', '2024-03-01 UTC')`, [merchant, pix]);
  await migrate(db);
  const capture = (await statement(db, merchant, 100, 0)).rows.find((row) => row.kind === 'capture' && row.charge_id === pix);
  assert.equal(capture.created_at.toISOString(), '2024-02-01T00:00:00.000Z');
  assert.equal(capture.available_at.toISOString(), '2024-02-01T00:00:00.000Z');
  const { rows: [refund] } = await db.query("SELECT created_at, amount_cents FROM balance_entries WHERE charge_id = $1 AND kind = 'refund'", [pix]);
  assert.equal(refund.created_at.toISOString(), '2024-03-01T00:00:00.000Z');
  assert.equal(refund.amount_cents, -100);
  const { rows } = await db.query('SELECT charge_id, issued_at FROM invoices WHERE merchant_id = $1', [merchant]);
  const dates = new Map(rows.map(({ charge_id, issued_at }) => [charge_id, issued_at.toISOString()]));
  assert.equal(dates.get(pix), '2024-02-01T00:00:00.000Z');
  assert.equal(dates.get(card), '2024-02-02T00:00:00.000Z');
  assert.equal(dates.get(unknown), '2024-03-01T00:00:00.000Z');
  await assert.rejects(db.query('UPDATE balance_entries SET created_at = now()'), /append-only/);
});
