import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { session, signup } from '../backend/auth.ts';
import { discountedAmount } from '../backend/coupons.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { createPortalLink, verifyPortal } from '../backend/portal.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { billSubscriptionOne, retrySubscriptionOne } from '../backend/subscriptions.ts';

test('coupon durations, rounding and free periods', () => {
  assert.equal(discountedAmount(999, 0, 'percent', 50, 1), 500);
  assert.equal(discountedAmount(999, 1, 'percent', 50, 1), 999);
  assert.equal(discountedAmount(999, 200, 'fixed', 1200, null), 0);
});

test('portal capabilities expire at their deadline and reject a different signing key', () => {
  const key = randomBytes(32);
  const [merchant, customer] = [randomUUID(), randomUUID()];
  const now = Date.now();
  const { url, expires_at, id } = createPortalLink('https://example.test', key, merchant, customer, now);
  const token = new URL(url).pathname.split('/').at(-1)!;
  assert.deepEqual(verifyPortal(key, token, now), { merchant, customer, id });
  assert.equal(verifyPortal(key, token, expires_at.getTime()), undefined);
  assert.equal(verifyPortal(randomBytes(32), token, now), undefined);
});

const connection = process.env.TEST_DATABASE_URL;
test('merchant coupons, dunning and portal preserve tenant and customer boundaries', { skip: !connection }, async (t) => {
  const schema = 'billing_test_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connectionUrl = new URL(connection!);
  connectionUrl.searchParams.set('options', `-c search_path=${schema}`);
  const db = openDatabase(connectionUrl.href);
  const key = randomBytes(32);
  const base = 'http://127.0.0.1';
  await migrate(db);
  const app = createSaasServer({ db, encryptionKey: key, baseUrl: base, providers: { sandbox: sandbox(base, key) } });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  const address = app.address();
  assert(address && typeof address !== 'string');
  const origin = `${base}:${address.port}`;
  const merchant = (await signup(db, 'shop@example.test', 'integration password'))!;
  const other = (await signup(db, 'other@example.test', 'integration password'))!;
  const headers = async (id: string) => ({ cookie: 'payment_session=' + await session(db, id), 'x-merchant-id': id,
    'content-type': 'application/json' });
  const owner = await headers(merchant);
  const stranger = await headers(other);
  const request = (path: string, method = 'GET', body?: object, auth = owner) => fetch(origin + '/dashboard/v1/' + path, {
    method, headers: auth, body: body && JSON.stringify(body),
  });
  async function create(path: string, data: object, auth = owner) {
    const response = await request(path, 'POST', data, auth);
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    return body;
  }
  const buyer = await create('customers', { name: 'Teste <privado>', email: 'buyer@example.test' });
  const another = await create('customers', { name: 'Outro cliente', email: 'another@example.test' });
  const foreign = await create('customers', { name: 'Outer tenant', email: 'foreign@example.test' }, stranger);
  const plan = await create('plans', { name: 'Plano interno', amount_cents: 2000, interval: 'month' });
  const code = { code: 'FIRST', kind: 'percent', value: 25, periods: 1, max_redemptions: 1 };
  const coupon = await create('coupons', code);
  assert.equal((await request('coupons/' + coupon.id, 'GET', undefined, stranger)).status, 404);
  const expired = await create('coupons', { ...code, code: 'EXPIRED' });
  const pastExpiry = '2020-01-02T03:04:05.678Z';
  await db.query('UPDATE coupons SET expires_at = $2 WHERE id = $1', [expired.id, pastExpiry]);
  const expiredInput = { ...code, code: 'EXPIRED', value: 50, expires_at: pastExpiry };
  const editExpired = await request('coupons/' + expired.id, 'PUT', expiredInput);
  assert.equal(editExpired.status, 200);
  const edited = await editExpired.json();
  assert.equal(edited.value, 50);
  assert.equal(edited.expires_at, pastExpiry);
  assert.equal((await request('coupons', 'POST', { ...expiredInput, code: 'CREATED-EXPIRED' })).status, 400);
  assert.equal((await request('coupons/' + expired.id, 'PUT', { ...expiredInput, expires_at: 'not a date' })).status, 400);
  const input = { plan_id: plan.id, customer_id: buyer.id, coupon_code: 'FIRST' };
  assert.equal((await request('subscriptions', 'POST', { ...input, coupon_code: 'EXPIRED' })).status, 409);
  const redeem = await Promise.all([request('subscriptions', 'POST', input), request('subscriptions', 'POST', input)]);
  assert.deepEqual(redeem.map((r) => r.status).sort(), [201, 409]);
  const subscription = await redeem.find((r) => r.status === 201)!.json();
  assert.equal((await request('coupons/' + coupon.id, 'PUT', { ...code, value: 75 })).status, 200);
  assert.equal((await request('coupons/' + coupon.id, 'DELETE')).status, 204);
  assert.equal(await billSubscriptionOne(db, base, key), true);
  const load = async () => (await (await request('subscriptions/' + subscription.id)).json());
  const current = async () => (await load()).current_charge_id;
  const charge = async (id: string) => (await (await request('charges/' + id)).json());
  const initial = await current();
  assert.equal((await charge(initial)).amount_cents, 1500);

  const portal = await create('customers/' + buyer.id + '/portal', {});
  assert.equal((await request('customers/' + foreign.id + '/portal', 'POST', {})).status, 404);
  const otherSub = await create('subscriptions', { customer_id: another.id, plan_id: plan.id });
  await db.query("UPDATE subscriptions SET next_bill_at = now() + interval '1 month' WHERE id = $1", [otherSub.id]);
  const portalPath = new URL(portal.url).pathname;
  const view = await fetch(origin + portalPath);
  assert.equal(view.status, 200);
  assert.equal(view.headers.get('cache-control'), 'no-store');
  assert.equal(view.headers.get('referrer-policy'), 'strict-origin');
  const html = await view.text();
  assert.match(html, /Teste &lt;privado&gt;/);
  assert.match(html, /15,00/);
  assert(!html.includes(otherSub.id));
  const cancel = (id: string, requestOrigin: string | null = base) => fetch(origin + portalPath, { method: 'POST',
    headers: requestOrigin === null ? undefined : { origin: requestOrigin },
    body: new URLSearchParams({ subscription_id: id }), redirect: 'manual' });
  for (const requestOrigin of ['https://other.example.test', 'null', null]) {
    assert.equal((await cancel(subscription.id, requestOrigin)).status, 403);
    assert.equal((await load()).cancel_at_period_end, false);
  }
  assert.equal((await cancel(otherSub.id)).status, 404);
  assert.equal((await cancel(subscription.id)).status, 303);
  assert.match(await (await fetch(origin + portalPath)).text(), /Cancelamento agendado/);
  const links = 'customers/' + buyer.id + '/portal';
  const secondPortal = await create(links, {});
  assert.notEqual(portal.url, secondPortal.url);
  const list = async () => (await (await request(links)).json()).items.map(({ id }: { id: string }) => id).sort();
  assert.deepEqual(await list(), [portal.id, secondPortal.id].sort());
  assert.equal((await request('customers/' + another.id + '/portal/' + portal.id, 'DELETE')).status, 404);
  assert.equal((await request(links + '/' + portal.id, 'DELETE')).status, 204);
  assert.deepEqual(await list(), [secondPortal.id]);
  assert.equal((await fetch(origin + portalPath)).status, 404);
  assert.equal((await cancel(subscription.id)).status, 404);
  const secondPath = origin + new URL(secondPortal.url).pathname;
  assert.equal((await fetch(secondPath)).status, 200);
  await db.query(`INSERT INTO charges (id, merchant_id, customer_id, amount_cents, method, provider, kind, status)
    SELECT gen_random_uuid(), $1, $2, 7777, 'PIX', 'sandbox', 'charge', 'pending' FROM generate_series(1, 10)`,
  [merchant, buyer.id]);
  await db.query(`INSERT INTO subscriptions (id, merchant_id, customer_id, plan_id, status, billing_anchor, created_at)
    SELECT gen_random_uuid(), $1, $2, $3, 'canceled', now(), now() FROM generate_series(1, 10)`, [merchant, buyer.id, plan.id]);
  const portalNav = (html: string, param: string, fragment: string) => {
    const href = [...html.matchAll(/<a href="([^"]+)"/g)].map((match) => match[1].replaceAll('&amp;', '&'))
      .find((value) => value.includes(param + '=') && value.endsWith('#' + fragment));
    assert.ok(href, `missing ${param} link`);
    return new URL(href, secondPath);
  };
  const subscriptionIds = (html: string) => [...html.matchAll(/name="subscription_id"\s+value="([^"]+)"/g)].map((match) => match[1]);
  const firstPage = await (await fetch(secondPath)).text();
  assert.doesNotMatch(firstPage, /15,00/);
  assert.deepEqual(subscriptionIds(firstPage), []);
  const nextCharges = portalNav(firstPage, 'charges_after', 'charges');
  const chargePage = await (await fetch(nextCharges)).text();
  assert.match(chargePage, /15,00/);
  assert.doesNotMatch(chargePage, /77,77/);
  const priorCharges = portalNav(chargePage, 'charges_before', 'charges');
  const priorChargePage = await (await fetch(priorCharges)).text();
  assert.match(priorChargePage, /77,77/);
  assert.doesNotMatch(priorChargePage, /15,00/);
  const nextSubscriptions = portalNav(chargePage, 'subscriptions_after', 'subscriptions');
  assert.equal(nextSubscriptions.searchParams.get('charges_after'), nextCharges.searchParams.get('charges_after'));
  const subscriptionPage = await (await fetch(nextSubscriptions)).text();
  assert.match(subscriptionPage, /15,00/);
  assert.match(subscriptionPage, /Cancelamento agendado/);
  assert.equal((subscriptionPage.match(/<strong>Plano interno<\/strong>/g) ?? []).length, 1);
  const priorSubscriptions = portalNav(subscriptionPage, 'subscriptions_before', 'subscriptions');
  assert.equal(((await (await fetch(priorSubscriptions)).text()).match(/<strong>Plano interno<\/strong>/g) ?? []).length, 10);
  assert.match(await (await fetch(secondPath + '?charges_page=1')).text(), /15,00/);
  assert.match(await (await fetch(secondPath + '?subscriptions_page=1')).text(), /Cancelamento agendado/);
  const chargesAfter = nextCharges.searchParams.get('charges_after')!;
  const ownOtherPortal = await create('customers/' + another.id + '/portal', {});
  const foreignPortal = await create('customers/' + foreign.id + '/portal', {}, stranger);
  for (const path of [ownOtherPortal.url, foreignPortal.url]) {
    assert.equal((await fetch(origin + new URL(path).pathname + '?charges_after=' + chargesAfter)).status, 400);
  }
  const invalidPagination: Record<string, string>[] = [
    { charges_after: chargesAfter.slice(0, -1) + (chargesAfter.endsWith('a') ? 'b' : 'a') },
    { charges_after: chargesAfter, charges_page: '0' },
    { charges_after: chargesAfter, charges_before: chargesAfter },
    { charges_before: chargesAfter },
    { subscriptions_after: chargesAfter },
  ];
  for (const params of invalidPagination) {
    assert.equal((await fetch(secondPath + '?' + new URLSearchParams(params))).status, 400);
  }
  const redirect = await fetch(nextSubscriptions, { method: 'POST', headers: { origin: base },
    body: new URLSearchParams({ subscription_id: subscription.id }), redirect: 'manual' });
  assert.equal(redirect.status, 303);
  const redirected = new URL(redirect.headers.get('location')!, secondPath);
  assert.deepEqual([...redirected.searchParams], [...nextSubscriptions.searchParams]);

  const checkout = async (id: string, outcome: string) => fetch(origin + new URL((await charge(id)).checkout_url).pathname, {
    method: 'POST', body: new URLSearchParams({ outcome }),
  });
  assert.equal((await checkout(initial, 'declined')).status, 200);
  assert.equal((await load()).status, 'past_due');
  assert.equal(await retrySubscriptionOne(db, base, key), false);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const previous = await current();
    await db.query('UPDATE subscriptions SET dunning_at = now() WHERE id = $1', [subscription.id]);
    assert.deepEqual((await Promise.all([retrySubscriptionOne(db, base, key), retrySubscriptionOne(db, base, key)])).sort(), [false, true]);
    const next = await current();
    assert.notEqual(previous, next);
    assert.equal((await charge(next)).amount_cents, 1500);
    if (attempt < 3) assert.equal((await checkout(next, 'declined')).status, 200);
  }
  const last = await current();
  await db.query('UPDATE subscriptions SET dunning_at = now() WHERE id = $1', [subscription.id]);
  assert.equal(await retrySubscriptionOne(db, base, key), true);
  assert.equal((await load()).status, 'canceled');
  assert.equal((await charge(last)).status, 'declined');
  assert.equal((await db.query("SELECT 1 FROM email_outbox WHERE id LIKE 'dunning:%'")).rowCount, 4);
  assert.equal((await db.query('SELECT 1 FROM subscription_periods WHERE subscription_id = $1', [subscription.id])).rowCount, 1);

  const ending = await create('subscriptions', { plan_id: plan.id, customer_id: buyer.id });
  assert.equal(await billSubscriptionOne(db, base, key), true);
  const getEnding = async () => (await request('subscriptions/' + ending.id)).json();
  const firstCharge = (await getEnding()).current_charge_id;
  assert.equal((await checkout(firstCharge, 'declined')).status, 200);
  await db.query('UPDATE subscriptions SET dunning_at = now() WHERE id = $1', [ending.id]);
  assert.equal(await retrySubscriptionOne(db, base, key), true);
  const pendingRetry = (await getEnding()).current_charge_id;
  assert.notEqual(pendingRetry, firstCharge);
  assert.equal((await charge(pendingRetry)).status, 'pending');
  assert.equal((await request('subscriptions/' + ending.id + '/cancel', 'POST')).status, 200);
  await db.query('UPDATE subscriptions SET next_bill_at = now(), dunning_at = now() WHERE id = $1', [ending.id]);
  assert.equal(await retrySubscriptionOne(db, base, key), false);
  assert.equal(await billSubscriptionOne(db, base, key), true);
  const canceled = await getEnding();
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.current_charge_id, pendingRetry);
  assert.equal(canceled.dunning_at, null);
  assert.equal(canceled.next_bill_at, null);
  assert.equal((await checkout(pendingRetry, 'approved')).status, 200);
  assert.equal((await charge(pendingRetry)).status, 'declined');
  assert.equal((await getEnding()).status, 'canceled');
});
