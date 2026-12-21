import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { session, signup } from '../backend/auth.ts';
import { migrate, openDatabase, transaction } from '../backend/db.ts';
import { configureSandboxLedger } from '../backend/ledger.ts';
import { sandbox } from '../backend/providers.ts';
import { reconcileRefundOne } from '../backend/refunds.ts';
import { createSaasServer } from '../backend/saas.ts';
import { registerEndpoint } from '../backend/webhooks.ts';

const connection = process.env.TEST_DATABASE_URL;
const api = '/api/v1/';
const dashboard = '/dashboard/v1/';
const amount = { amount_cents: 100 };

test('refund and payout writes enforce permissions, validate inputs and replay once per merchant', { skip: !connection }, async (t) => {
  const schema = 'money_matrix_' + randomUUID().replaceAll('-', '');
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
  await configureSandboxLedger(db, '0', '0');
  const [a, b] = await Promise.all(['a', 'b'].map(async (name) => {
    const id = await signup(db, `${name}@example.test`, 'sandbox-password-123');
    assert.ok(id);
    return id;
  }));
  await db.query("INSERT INTO merchant_members (merchant_id, user_id, role) VALUES ($1, $2, 'viewer')", [a, b]);

  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const provider = sandbox(baseUrl, encryptionKey);
  const originalRefund = provider.refund!;
  const firstRefundStarted = Promise.withResolvers<void>();
  const allowFirstRefund = Promise.withResolvers<void>();
  let refundCalls = 0;
  let failNextRefund = false;
  provider.refund = async (...args) => {
    if (++refundCalls === 1) {
      firstRefundStarted.resolve();
      await allowFirstRefund.promise;
    }
    if (failNextRefund) {
      failNextRefund = false;
      throw new Error('Interrupted after the refund reservation');
    }
    return originalRefund(...args);
  };
  const server = createSaasServer({ db, providers: { sandbox: provider }, baseUrl, encryptionKey });
  server.listen(0, '127.0.0.1');
  t.after(() => {
    allowFirstRefund.resolve();
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `${baseUrl}:${address.port}`;
  const post = (route: string, body: object, headers: Record<string, string> = {}, key?: string) => fetch(origin + route, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', ...(key === undefined ? {} : { 'idempotency-key': key }) },
    body: JSON.stringify(body),
  });
  const owner = async (id: string) => ({ cookie: 'payment_session=' + await session(db, id), 'x-merchant-id': id });
  const ownerA = await owner(a);
  const ownerB = await owner(b);
  const viewer = { cookie: 'payment_session=' + await session(db, b, a), 'x-merchant-id': a };
  const stale = { ...ownerA, 'x-merchant-id': b };
  const apiKey = async (headers: Record<string, string>, scope: string) => {
    const response = await post(dashboard + 'api-keys', { name: scope, scopes: [scope] }, headers);
    assert.equal(response.status, 201);
    return { authorization: 'Bearer ' + (await response.json()).key };
  };
  const refundA = await apiKey(ownerA, 'refunds:write');
  const refundB = await apiKey(ownerB, 'refunds:write');
  const payoutA = await apiKey(ownerA, 'payouts:write');
  const payoutB = await apiKey(ownerB, 'payouts:write');
  const capture = async (headers: Record<string, string>) => {
    const response = await post(dashboard + 'charges', { amount_cents: 1000, method: 'PIX' }, headers, randomUUID());
    assert.equal(response.status, 201);
    const charge = await response.json();
    const checkout = await fetch(origin + new URL(charge.checkout_url).pathname,
      { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) });
    assert.equal(checkout.status, 200);
    assert.match(await checkout.text(), /Pagamento aprovado/);
    return charge.id as string;
  };
  const [chargeA, chargeB] = await Promise.all([capture(ownerA), capture(ownerB)]);
  const refund = (id: string) => `charges/${id}/refunds`;

  await t.test('rejects unauthorized writes and invalid requests without reserving a key', async () => {
    const cases = [
      { path: refund(chargeA), valid: refundA, wrong: payoutA, key: 'matrix-refund' },
      { path: 'payouts', valid: payoutA, wrong: refundA, key: 'matrix-payout' },
    ];
    for (const { path, valid, wrong, key } of cases) {
      assert.equal((await post(api + path, amount, {}, key)).status, 401, path);
      const denied = await post(api + path, amount, wrong, key);
      assert.equal(denied.status, 403, path);
      assert.equal((await denied.json()).code, 'insufficient_scope', path);
      assert.equal((await post(dashboard + path, amount, viewer, key)).status, 403, path);
      const context = await post(dashboard + path, amount, stale, key);
      assert.equal(context.status, 409, path);
      assert.equal((await context.json()).code, 'merchant_context_changed', path);
      for (const invalidKey of [undefined, 'a/b', 'k'.repeat(129)]) {
        assert.equal((await post(api + path, amount, valid, invalidKey)).status, 400, path);
      }
      for (const invalid of [0, -1, 1.5, '100', null, 100_000_001]) {
        assert.equal((await post(api + path, { amount_cents: invalid }, valid, key)).status, 400, `${path}: ${invalid}`);
      }
      assert.equal((await post(api + path, { ...amount, merchant_id: b }, valid, key)).status, 400, path);
      assert.equal((await post(api + path, { amount_cents: 1001 }, valid, key)).status, 409, path);
    }
    assert.equal((await post(api + 'payouts', {}, payoutA, 'matrix-payout')).status, 400);
    assert.equal((await post(api + refund('not-a-uuid'), amount, refundA, 'matrix-refund')).status, 404);
    assert.equal((await post(api + refund(chargeA), amount, refundB, 'matrix-refund')).status, 404);
    assert.equal(refundCalls, 0);
  });

  await t.test('replays a concurrent pending refund without repeating provider work', async () => {
    const route = api + refund(chargeA);
    const first = post(route, amount, refundA, 'matrix-refund');
    try {
      const entered = await Promise.race([firstRefundStarted.promise.then(() => true), first.then(() => false)]);
      assert.equal(entered, true);
      const pending = await post(route, amount, refundA, 'matrix-refund');
      assert.equal(pending.status, 202);
      const reservation = await pending.json();
      assert.equal(reservation.status, 'pending');
      assert.equal(refundCalls, 1);
      assert.equal((await post(route, { amount_cents: 101 }, refundA, 'matrix-refund')).status, 409);
      allowFirstRefund.resolve();
      const created = await first;
      assert.equal(created.status, 201);
      const approved = await created.json();
      assert.equal(approved.id, reservation.id);
      assert.equal(approved.status, 'approved');
      const replay = await post(dashboard + refund(chargeA), amount, ownerA, 'matrix-refund');
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), approved);
      const independent = await post(api + refund(chargeB), amount, refundB, 'matrix-refund');
      assert.equal(independent.status, 201);
      assert.notEqual((await independent.json()).id, approved.id);
      assert.equal(refundCalls, 2);
    } finally {
      allowFirstRefund.resolve();
      await first;
    }
  });

  await t.test('serializes duplicate payouts and isolates replay keys and balances', async () => {
    const route = api + 'payouts';
    const key = 'matrix-payout';
    const responses = await Promise.all([post(route, amount, payoutA, key), post(dashboard + 'payouts', amount, ownerA, key)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
    const [first, second] = await Promise.all(responses.map((response) => response.json()));
    assert.deepEqual(first, second);
    assert.equal((await post(route, { amount_cents: 101 }, payoutA, key)).status, 409);
    const independent = await post(route, amount, payoutB, key);
    assert.equal(independent.status, 201);
    assert.notEqual((await independent.json()).id, first.id);
    for (const headers of [ownerA, ownerB]) {
      const response = await fetch(origin + dashboard + 'balance-entries', { headers });
      assert.equal(response.status, 200);
      const { items } = await response.json();
      assert.deepEqual(items.filter(({ kind }: { kind: string }) => kind !== 'capture')
        .map(({ kind, amount_cents }: { kind: string; amount_cents: number }) => [kind, amount_cents]).sort(),
      [['payout', -100], ['refund', -100]]);
      const balance = await (await fetch(origin + dashboard + 'balance', { headers })).json();
      assert.deepEqual(balance, { currency: 'BRL', available_cents: '800', pending_cents: '0' });
    }
  });

  await t.test('recovers a due sandbox refund exactly once after interrupted submission', async () => {
    const charge = await capture(ownerA);
    await transaction(db, (client) => registerEndpoint(client, a, new URL('https://merchant.example.test/webhook'), encryptionKey));
    const route = api + refund(charge);
    const headers = refundA;
    const key = 'interrupted-sandbox-refund';
    failNextRefund = true;
    const reserved = await post(route, amount, headers, key);
    assert.equal(reserved.status, 202);
    const pending = await reserved.json();
    assert.equal(pending.status, 'pending');
    const worker = () => reconcileRefundOne(db, { sandbox: sandbox(baseUrl, encryptionKey) });
    assert.equal(await worker(), false, 'the first submission has a grace period');
    await db.query('UPDATE refunds SET next_reconcile_at = now() WHERE id = $1', [pending.id]);
    assert.deepEqual((await Promise.all([worker(), worker()])).sort(), [false, true]);
    assert.equal(await worker(), false);

    const replay = await post(route, amount, headers, key);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { ...pending, status: 'approved' });
    const { rows: [settled] } = await db.query(`
      SELECT status, refunded_cents,
        (SELECT count(*)::int FROM charge_events WHERE charge_id = $1 AND type = 'refunded') AS events,
        (SELECT count(*)::int FROM webhook_deliveries WHERE charge_id = $1 AND payload::jsonb->>'type' = 'charge.refunded') AS deliveries,
        ARRAY(SELECT amount_cents FROM balance_entries WHERE charge_id = $1 AND kind = 'refund') AS debits
      FROM charges WHERE id = $1`, [charge]);
    assert.deepEqual(settled, { status: 'partially_refunded', refunded_cents: 100, events: 1, deliveries: 1, debits: [-100] });
  });
});
