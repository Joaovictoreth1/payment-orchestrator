import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { migrate, openDatabase } from '../backend/db.ts';
import { listRecipients } from '../backend/splits.ts';

const connection = process.env.TEST_DATABASE_URL;
test('recipient pagination preserves tenant scope and descending ID order for tied timestamps', { skip: !connection }, async (t) => {
  const schema = 'recipients_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(db);
  const { rows: [index] } = await db.query<{ indexdef: string }>(`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = current_schema() AND tablename = 'recipients' AND indexname = 'recipients_merchant_created'`);
  assert.match(index.indexdef, /USING btree \(merchant_id, created_at DESC, id DESC\)$/);

  const [merchant, other] = [randomUUID(), randomUUID()];
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
  await db.query("INSERT INTO merchants (id, email) VALUES ($1, 'own@example.test'), ($2, 'other@example.test')", [merchant, other]);
  await db.query(`
    INSERT INTO recipients (merchant_id, id, name, created_at) VALUES
    ($1, $3, 'Newest', '2025-01-03Z'), ($1, $4, 'Second', '2025-01-02Z'),
    ($1, $5, 'Third', '2025-01-02Z'), ($2, $3, 'Other tenant', '2025-01-04Z')`, [merchant, other, ...ids]);
  const first = await listRecipients(db, merchant, 1, 0);
  assert.deepEqual(first.rows.map(({ id, name }) => [id, name]), [[ids[0], 'Newest']]);
  const second = await listRecipients(db, merchant, 3, 1);
  assert.deepEqual(second.rows.map(({ id, available_cents, pending_cents }) => [id, available_cents, pending_cents]), [
    [ids[2], '0', '0'], [ids[1], '0', '0'],
  ]);
});
