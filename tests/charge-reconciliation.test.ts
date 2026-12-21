import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { reconcileOne } from '../backend/charges.ts';
import { migrate, openDatabase, transaction } from '../backend/db.ts';
import { sandbox } from '../backend/providers.ts';

const connection = process.env.TEST_DATABASE_URL;
type PlanNode = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; Plans?: PlanNode[] };
type Plan = { 'Execution Time': number; Plan: PlanNode & { 'Shared Hit Blocks': number; 'Shared Read Blocks': number } };

function planContains(node: PlanNode, match: (value: PlanNode) => boolean): boolean {
  return match(node) || (node.Plans?.some((child) => planContains(child, match)) ?? false);
}

test('charge reconciliation skips locked work and avoids scanning terminal history when idle', { skip: !connection }, async (t) => {
  const schema = 'charge_reconcile_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  const url = new URL(connection!);
  url.searchParams.set('options', [url.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' '));
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  const merchant = randomUUID();
  await db.query("INSERT INTO merchants (id, email) VALUES ($1, 'reconcile@example.test')", [merchant]);
  const [first, second] = [randomUUID(), randomUUID()].sort();
  const [remote, remoteFresh, sandboxFresh, sandboxPending] = Array.from({ length: 4 }, () => randomUUID());
  await db.query(`
    INSERT INTO charges (merchant_id, id, amount_cents, method, kind, status, provider, updated_at)
    VALUES
      ($1, $2, 1000, 'PIX', 'charge', 'processing', 'sandbox', now() - interval '2 minutes'),
      ($1, $3, 1000, 'PIX', 'charge', 'processing', 'sandbox', now() - interval '2 minutes'),
      ($1, $4, 1000, 'PIX', 'charge', 'unknown', 'mercado_pago', now() - interval '90 seconds'),
      ($1, $5, 1000, 'PIX', 'charge', 'pending', 'mercado_pago', now() - interval '40 seconds'),
      ($1, $6, 1000, 'PIX', 'charge', 'processing', 'sandbox', now()),
      ($1, $7, 1000, 'PIX', 'charge', 'pending', 'sandbox', now() - interval '1 day')`,
  [merchant, first, second, remote, remoteFresh, sandboxFresh, sandboxPending]);

  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const local = sandbox(baseUrl, encryptionKey);
  const claimed: string[] = [];
  const run = () => reconcileOne(db, {
    sandbox: { ...local, async create(payment) { claimed.push(payment.id); return local.create(payment); } },
    mercado_pago: { ...local, async reconcile(payment) { claimed.push(payment.id); return undefined; } },
  }, encryptionKey, baseUrl);
  await transaction(db, async (client) => {
    await client.query('SELECT id FROM charges WHERE id = $1 FOR UPDATE', [first]);
    await run();
    assert.deepEqual(claimed, [second]);
  });
  await run();
  await run();
  await run();
  assert.deepEqual(claimed, [second, first, remote]);

  await transaction(db, async (client) => {
    await client.query("UPDATE charges SET updated_at = now() + interval '1 day' WHERE id = ANY($1::uuid[])",
      [[remote, remoteFresh, sandboxFresh]]);
    await client.query('ALTER TABLE charges DISABLE TRIGGER count_charge_status');
    await client.query(`
      INSERT INTO charges (merchant_id, id, amount_cents, method, kind, status, provider, updated_at)
      SELECT $1, gen_random_uuid(), 1000, 'PIX', 'charge', 'declined', 'mercado_pago', now() - interval '1 day'
      FROM generate_series(1, 60000)`, [merchant]);
    await client.query('ALTER TABLE charges ENABLE TRIGGER count_charge_status');
    await client.query('ANALYZE charges');
  });
  const query = db.query.bind(db);
  const mock = t.mock.method(db, 'query', async (sql: string) => {
    const explain = 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql;
    const { rows: [indexed] } = await query<{ 'QUERY PLAN': Plan[] }>(explain);
    const { rows: [unindexed] } = await transaction(db, async (client) => {
      await client.query('SAVEPOINT compare_without_index');
      await client.query('DROP INDEX charges_reconciliation_due');
      const result = await client.query<{ 'QUERY PLAN': Plan[] }>(explain);
      await client.query('ROLLBACK TO SAVEPOINT compare_without_index');
      return result;
    });
    const [baseline] = unindexed['QUERY PLAN'];
    const [optimized] = indexed['QUERY PLAN'];
    assert.ok(planContains(baseline.Plan, (node) => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'charges'));
    assert.ok(planContains(optimized.Plan, (node) => node['Index Name'] === 'charges_reconciliation_due'
      && Boolean(node['Index Cond']?.includes('updated_at <'))));
    const buffers = (plan: Plan) => plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'];
    t.diagnostic(`Idle claim over 60000 terminal rows: ${baseline['Execution Time'].toFixed(3)} ms / ${buffers(baseline)} buffers without index; ${optimized['Execution Time'].toFixed(3)} ms / ${buffers(optimized)} buffers indexed`);
    return query(sql);
  });
  try { await run(); } finally { mock.mock.restore(); }
  assert.deepEqual(claimed, [second, first, remote]);
});
