import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApiKey } from '../backend/auth.ts';
import { migrate, openDatabase, transaction } from '../backend/db.ts';
import { sandbox } from '../backend/providers.ts';
import { decodeRecipientCursor, encodeRecipientCursor } from '../backend/recipient-cursor.ts';
import { createSaasServer } from '../backend/saas.ts';
import { listRecipients } from '../backend/splits.ts';

const connection = process.env.TEST_DATABASE_URL;

test('recipient cursors round-trip exact timestamps and reject invalid or foreign tokens', () => {
  const key = randomBytes(32);
  const merchant = randomUUID();
  const position = { timestamp: '2025-01-02T00:00:00.000001Z', id: randomUUID() };
  const cursor = encodeRecipientCursor(key, merchant, position);
  assert.deepEqual(decodeRecipientCursor(key, merchant, cursor), position);
  assert.equal(decodeRecipientCursor(key, randomUUID(), cursor), undefined);
  assert.equal(decodeRecipientCursor(key, merchant, cursor.replace(/^v1\.(.)/, (_, char) => `v1.${char === 'a' ? 'b' : 'a'}`)), undefined);
  assert.equal(decodeRecipientCursor(key, merchant, 'bogus'), undefined);
});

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

  const earlier = randomUUID();
  const sharedTime = '2025-01-02T00:00:00.000002Z';
  await db.query('UPDATE recipients SET created_at = $1 WHERE merchant_id = $2 AND id = ANY($3::uuid[])', [sharedTime, merchant, ids.slice(1)]);
  await db.query("INSERT INTO recipients (merchant_id, id, name, created_at) VALUES ($1, $2, 'Earlier', '2025-01-02T00:00:00.000001Z')", [merchant, earlier]);
  const [ownKey, otherKey] = await Promise.all([merchant, other].map((tenant) =>
    transaction(db, (client) => createApiKey(client, tenant, 'Integration', ['read'], null))));
  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const server = createSaasServer({ db, encryptionKey, baseUrl, providers: { sandbox: sandbox(baseUrl, encryptionKey) } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const list = (args: Record<string, string>, key = ownKey.key) => fetch(
    `${baseUrl}:${address.port}/api/v1/recipients?${new URLSearchParams(args)}`, { headers: { Authorization: `Bearer ${key}` } });
  const read = async (args: Record<string, string>) => {
    const response = await list(args);
    assert.equal(response.status, 200);
    return response.json();
  };
  const start = await read({ limit: '2', offset: '0' });
  assert.equal(start.next_offset, 2);
  assert.deepEqual(start.items.map((item: { id: string }) => item.id), [ids[0], ids[2]]);
  assert.equal('cursor_timestamp' in start.items[0], false);
  let cursor = start.next_cursor;
  for (const [expected, remaining] of [[ids[1], true], [earlier, false]] as const) {
    const next = await read({ limit: '1', after: cursor });
    assert.equal(next.next_offset, null);
    assert.equal(next.next_cursor !== null, remaining);
    assert.equal(next.items[0].id, expected);
    cursor = next.next_cursor;
  }
  const legacy = await read({ limit: '2', offset: '2' });
  assert.deepEqual(legacy.items.map((item: { id: string }) => item.id), [ids[1], earlier]);
  assert.equal(legacy.next_offset, null);
  assert.equal((await list({ after: start.next_cursor }, otherKey.key)).status, 400);
  assert.equal((await list({ after: start.next_cursor, offset: '0' })).status, 400);
  assert.equal((await list({ after: start.next_cursor.slice(0, -1) + (start.next_cursor.endsWith('a') ? 'b' : 'a') })).status, 400);
  assert.equal((await list({ after: '' })).status, 400);

  await db.query(`
    INSERT INTO recipients (merchant_id, id, name, created_at)
    SELECT $1, gen_random_uuid(), 'Benchmark recipient', '2024-01-01Z'::timestamptz + n * interval '1 second'
    FROM generate_series(1, 30000) AS n`, [merchant]);
  await db.query('ANALYZE recipients');
  const { rows: [boundary] } = await listRecipients(db, merchant, 1, 4999);
  const position = { timestamp: boundary.cursor_timestamp, id: boundary.id };
  const query = db.query.bind(db);
  const plans: Array<{ 'Execution Time': number; Plan: PlanNode }> = [];
  type PlanNode = { 'Index Name'?: string; 'Index Cond'?: string; 'Actual Rows': number; Plans?: PlanNode[] };
  const findIndexScan = (node: PlanNode): PlanNode | undefined => node['Index Name'] === 'recipients_merchant_created'
    ? node : node.Plans?.map(findIndexScan).find(Boolean);
  const trace = t.mock.method(db, 'query', async (sql: string, parameters: unknown[]) => {
    const { rows } = await query<{ 'QUERY PLAN': typeof plans }>('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, parameters);
    plans.push(rows[0]['QUERY PLAN'][0]);
    return query(sql, parameters);
  });
  try {
    for (let i = 0; i < 7; i++) {
      const offset = await listRecipients(db, merchant, 26, 5000);
      const keyset = await listRecipients(db, merchant, 26, position);
      assert.deepEqual(keyset.rows, offset.rows);
    }
  } finally {
    trace.mock.restore();
  }
  const offsetScan = findIndexScan(plans[0].Plan);
  const keysetScan = findIndexScan(plans[1].Plan);
  assert.ok(offsetScan && keysetScan);
  assert.equal(offsetScan['Actual Rows'], 5026);
  assert.equal(keysetScan['Actual Rows'], 26);
  assert.match(keysetScan['Index Cond'] ?? '', /ROW\(created_at, id\) < ROW/);
  const median = (parity: number) => plans.filter((_, i) => i % 2 === parity).slice(1)
    .map((plan) => plan['Execution Time']).sort((a, b) => a - b).slice(2, 4)
    .reduce((a, b) => a + b, 0) / 2;
  t.diagnostic(`PostgreSQL EXPLAIN ANALYZE, depth 5000, warm median: offset ${median(0).toFixed(3)} ms; keyset ${median(1).toFixed(3)} ms; index rows 5026 → 26`);
});
