import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { session, signup } from '../backend/auth.ts';
import { expireBoletoOne } from '../backend/charges.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sandbox } from '../backend/providers.ts';
import { validateRiskRules } from '../backend/risk.ts';
import { createSaasServer } from '../backend/saas.ts';
import { billSubscriptionOne, retrySubscriptionOne } from '../backend/subscriptions.ts';

const connection = process.env.TEST_DATABASE_URL;

test('rule validation returns a normalized domain without changing the supplied rule', () => {
  const rule = Object.freeze({ kind: 'domain', action: 'review', domain: '  EXAMPLE.test ' });
  assert.deepEqual(validateRiskRules([rule]), [{ ...rule, domain: 'example.test' }]);
  assert.equal(validateRiskRules([{ ...rule, unexpected: true }]), undefined);
});

test('risk rules are deterministic before provider submission, and dashboard review is audited', { skip: !connection }, async (t) => {
  const schema = 'risk_test_' + randomUUID().replaceAll('-', '');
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
  const merchant = (await signup(db, 'risk@example.test', 'sandbox-password-123'))!;
  const other = (await signup(db, 'other@example.test', 'sandbox-password-123'))!;
  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const provider = sandbox(baseUrl, encryptionKey);
  const create = t.mock.method(provider, 'create');
  const server = createSaasServer({ db, providers: { sandbox: provider }, baseUrl, encryptionKey });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const origin = `${baseUrl}:${addr.port}/dashboard/v1/`;
  const headers = (id: string, credential: string) => ({ cookie: 'payment_session=' + credential, 'x-merchant-id': id });
  const auth = headers(merchant, await session(db, merchant));
  const otherAuth = headers(other, await session(db, other));
  const request = (path: string, data: object, method = 'POST', h = auth, key: string = randomUUID()) => fetch(origin + path, {
    method, headers: { ...h, 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(data),
  });
  const rules = (items: object[]) => request('risk-rules', { rules: items }, 'PUT');
  const charge = (amount_cents: number, customer_id?: string, key?: string, h = auth) =>
    request('charges', { amount_cents, method: 'PIX', customer_id }, 'POST', h, key);
  const review = (id: string, outcome: string, h = auth) => request(`charges/${id}/review`, { outcome }, 'POST', h);
  const buyer = await (await request('customers', { name: 'Buyer', email: 'payer@blocked.test' })).json();
  const search = async (query: string, h = auth) => (await (await fetch(origin + 'search?q=' + encodeURIComponent(query), { headers: h })).json()).items;
  assert.deepEqual(await search('blocked.test'), [{ id: buyer.id, screen: 'customers', name: 'Buyer', email: 'payer@blocked.test' }]);
  assert.deepEqual(await search('blocked.test', otherAuth), []);
  await request('webhook-endpoints', { url: 'https://events.example.test/' });
  assert.equal((await rules([{ kind: 'velocity', action: 'block', window_seconds: 86401, max_attempts: 1, dimension: 'ip' }])).status, 400);
  assert.equal((await rules([{ kind: 'amount', action: 'review', min_cents: 1000 }, { kind: 'domain', action: 'block', domain: 'BLOCKED.test' }])).status, 200);
  const blocked = await (await charge(1500, buyer.id)).json();
  assert.deepEqual(await search(blocked.id), [{ id: blocked.id, screen: 'charges', amount_cents: 1500, status: 'declined' }]);
  assert.deepEqual(await search(blocked.id, otherAuth), []);
  assert.equal(blocked.status, 'declined');
  assert.equal(blocked.checkout_url, null);
  const held = await (await charge(1500, undefined, 'held')).json();
  assert.equal(held.status, 'requires_review');
  assert.equal((await (await charge(1500, undefined, 'held')).json()).id, held.id);
  assert.equal(create.mock.callCount(), 0);
  assert.equal((await review(held.id, 'approve', otherAuth)).status, 404);
  const approvals = await Promise.all([review(held.id, 'approve'), review(held.id, 'approve')]);
  assert.deepEqual(approvals.map((res) => res.status).sort(), [200, 409]);
  const released = await approvals.find((res) => res.ok)!.json();
  assert.equal(released.status, 'pending');
  assert.ok(released.checkout_url);
  assert.equal(create.mock.callCount(), 1);
  const toDecline = await (await charge(1500)).json();
  assert.equal((await (await review(toDecline.id, 'decline')).json()).status, 'declined');
  assert.equal(create.mock.callCount(), 1);
  const events = (await db.query<{ action: string }>("SELECT action FROM audit_log WHERE target_id = $1 ORDER BY id", [held.id])).rows;
  assert.deepEqual(events.map(({ action }) => action), ['charge.requires_review', 'charge.review_approved']);
  const hooks = (await db.query<{ event: string }>("SELECT payload::jsonb ->> 'type' AS event FROM webhook_deliveries ORDER BY created_at")).rows;
  assert(hooks.some(({ event }) => event === 'charge.review_approved'));

  for (const dimension of ['customer', 'email', 'ip']) {
    await db.query('UPDATE charge_risk_signals SET created_at = now() - interval \'1 day\'');
    assert.equal((await rules([{ kind: 'velocity', action: 'review', dimension, max_attempts: 1, window_seconds: 60 }])).status, 200);
    const calls = await Promise.all([charge(100, buyer.id), charge(100, buyer.id)]);
    assert.deepEqual((await Promise.all(calls.map((res) => res.json()))).map((row) => row.status).sort(), ['pending', 'requires_review']);
  }
  assert.equal((await (await charge(100, undefined, undefined, otherAuth)).json()).status, 'pending');

  await rules([]);
  const boleto = (days: number) => request('charges', { amount_cents: 2500, method: 'BOLETO', boleto_due_days: days });
  assert.equal((await boleto(31)).status, 400);
  assert.equal((await request('charges', { amount_cents: 2500, method: 'BOLETO', provider: 'mercado_pago' })).status, 400);
  const expired = await (await boleto(1)).json();
  assert.equal(expired.boleto.barcode.length, 44);
  await db.query("UPDATE charges SET boleto_expires_at = now() - interval '1 hour' WHERE id = $1", [expired.id]);
  await expireBoletoOne(db, encryptionKey, baseUrl);
  const host = new URL(origin).origin;
  const pay = (url: string) => fetch(host + new URL(url).pathname, { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) });
  assert.match(await (await pay(expired.checkout_url)).text(), /Boleto vencido/);
  const stale = await (await boleto(1)).json();
  await db.query("UPDATE charges SET boleto_expires_at = now() - interval '1 hour' WHERE id = $1", [stale.id]);
  assert.match(await (await pay(stale.checkout_url)).text(), /Boleto vencido/);
  const current = await (await boleto(2)).json();
  assert.match(await (await pay(current.checkout_url)).text(), /Pagamento aprovado/);
  assert.equal((await db.query("SELECT count(*)::int AS total FROM webhook_deliveries WHERE payload::jsonb ->> 'type' = 'charge.expired'")).rows[0].total, 2);

  const plan = await (await request('plans', { name: 'Risk test', amount_cents: 1500, interval: 'month' })).json();
  const subscribe = async () => (await (await request('subscriptions', { plan_id: plan.id, customer_id: buyer.id })).json()).id;
  const subscription = async (id: string) => (await db.query('SELECT * FROM subscriptions WHERE id = $1', [id])).rows[0];
  const readCharge = async (id: string) => (await db.query('SELECT * FROM charges WHERE id = $1', [id])).rows[0];
  const hold = [{ kind: 'amount', action: 'review', min_cents: 1000 }];
  await rules(hold);
  const sub = await subscribe();
  assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), true);
  const initial = (await subscription(sub)).current_charge_id;
  assert.equal((await readCharge(initial)).status, 'requires_review');
  assert.equal((await readCharge(initial)).checkout_url, null);
  assert.equal((await subscription(sub)).dunning_at, null);
  assert.equal((await review(initial, 'decline')).status, 200);
  assert.equal((await subscription(sub)).status, 'past_due');
  await db.query('UPDATE subscriptions SET dunning_at = now() WHERE id = $1', [sub]);
  assert.equal(await retrySubscriptionOne(db, baseUrl, encryptionKey), true);
  const retry = (await subscription(sub)).current_charge_id;
  assert.notEqual(initial, retry);
  assert.equal((await readCharge(retry)).status, 'requires_review');
  await db.query('UPDATE subscriptions SET dunning_at = now(), next_bill_at = now() WHERE id = $1', [sub]);
  assert.equal(await retrySubscriptionOne(db, baseUrl, encryptionKey), false);
  assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), false);
  const releasedRetry = await (await review(retry, 'approve')).json();
  assert.equal(releasedRetry.status, 'pending');
  assert.equal(await retrySubscriptionOne(db, baseUrl, encryptionKey), false);
  assert.match(await (await pay(releasedRetry.checkout_url)).text(), /Pagamento aprovado/);
  assert.equal((await subscription(sub)).status, 'active');
  assert.equal((await subscription(sub)).dunning_at, null);

  assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), true);
  const canceledHold = (await subscription(sub)).current_charge_id;
  assert.equal((await readCharge(canceledHold)).status, 'requires_review');
  await request('subscriptions/' + sub + '/cancel', {});
  await db.query('UPDATE subscriptions SET next_bill_at = now() WHERE id = $1', [sub]);
  assert.equal((await review(canceledHold, 'approve')).status, 409);
  assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), true);
  assert.equal((await readCharge(canceledHold)).status, 'declined');
  assert.equal((await subscription(sub)).status, 'canceled');
  const auditTrail = (await db.query('SELECT actor_kind, action FROM audit_log WHERE target_id = $1 ORDER BY id', [canceledHold])).rows;
  assert.deepEqual(auditTrail, [{ actor_kind: 'system', action: 'charge.requires_review' }, { actor_kind: 'system', action: 'charge.review_declined' }]);

  await t.test('a held charge cannot stall cancellation after an unbilled renewal', async () => {
    const delayed = await subscribe();
    assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), true);
    const heldCharge = (await subscription(delayed)).current_charge_id;
    assert.equal((await readCharge(heldCharge)).status, 'requires_review');
    await db.query(`UPDATE subscriptions SET billing_anchor = anchor AT TIME ZONE 'UTC',
      next_bill_at = (anchor + interval '1 month') AT TIME ZONE 'UTC'
      FROM (SELECT (statement_timestamp() AT TIME ZONE 'UTC') - interval '1 month 2 days' AS anchor) dates
      WHERE id = $1`, [delayed]);
    assert.equal((await request('subscriptions/' + delayed + '/cancel', {})).status, 200);
    assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), false, 'Do not cancel before the period ends');
    assert.equal((await readCharge(heldCharge)).status, 'requires_review');

    await db.query(`UPDATE subscriptions SET billing_anchor = '2024-01-31 12:00:00+00',
      next_bill_at = '2024-02-29 12:00:00+00', cancel_requested_at = '2024-03-01 12:00:00+00'
      WHERE id = $1`, [delayed]);
    assert.equal((await review(heldCharge, 'approve')).status, 409);
    assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), true, 'Cancel even though the held charge prevented renewal');
    const ended = await subscription(delayed);
    assert.equal(ended.status, 'canceled');
    assert.equal(ended.next_bill_at, null);
    assert.equal(ended.current_charge_id, heldCharge);
    assert.equal(ended.period_number, 1);
    assert.equal((await readCharge(heldCharge)).status, 'declined');
    assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), false);
  });

  await rules([{ kind: 'domain', action: 'block', domain: 'blocked.test' }]);
  const blockedSub = await subscribe();
  assert.equal(await billSubscriptionOne(db, baseUrl, encryptionKey), true);
  const blockedInitial = await subscription(blockedSub);
  assert.equal((await readCharge(blockedInitial.current_charge_id)).status, 'declined');
  assert.equal(blockedInitial.status, 'past_due');
  assert.ok(blockedInitial.dunning_at);
});
