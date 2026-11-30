import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { digest } from '../backend/auth.ts';
import { reconcileOne } from '../backend/charges.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { deliverOne, signDelivery } from '../backend/webhooks.ts';

const connection = process.env.TEST_DATABASE_URL;
test('PostgreSQL merchant API, hosted checkout, idempotency, and merchant webhooks', { skip: !connection }, async (t) => {
  const db = openDatabase(connection!);
  t.after(() => db.end());
  await migrate(db);
  await migrate(db);
  const encryptionKey = randomBytes(32);
  let providerAttempts = 0;
  const remote = {
    async create() { providerAttempts++; throw new Error('timeout'); },
    async reconcile() { return { status: 'approved' as const }; },
  };
  const origin = 'http://127.0.0.1';
  const launch = async () => {
    const server = createSaasServer({
      db, encryptionKey, providers: { sandbox: sandbox(origin), mercado_pago: remote }, baseUrl: origin,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return {
      base: `${origin}:${address.port}`,
      close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
    };
  };
  let instance = await launch();
  try {
    function request(path: string, options: { body?: object; cookie?: string; key?: string; idempotency?: string; method?: string } = {}) {
      const { body, cookie, key, idempotency, method } = options;
      return fetch(instance.base + path, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
        },
        body: body && JSON.stringify(body),
      });
    }
    async function signup() {
      const credentials = { email: `${randomUUID()}@example.com`, password: 'only a test password' };
      const response = await request('/dashboard/v1/signup', { body: credentials });
      assert.equal(response.status, 201);
      assert.match(response.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
      return { credentials, cookie: response.headers.get('set-cookie')!.split(';')[0], id: (await response.json()).id };
    }
    async function makeKey(cookie: string) {
      const response = await request('/dashboard/v1/api-keys', { cookie, body: { name: 'Integration' } });
      assert.equal(response.status, 201);
      return response.json();
    }
    const a = await signup();
    const b = await signup();
    assert.equal((await request('/dashboard/v1/login', { body: { ...a.credentials, password: 'wrong' } })).status, 401);
    assert.equal((await request('/dashboard/v1/login', { body: a.credentials })).status, 200);
    const { rows: [merchant] } = await db.query('SELECT password_hash FROM merchants WHERE id=$1', [a.id]);
    assert.match(merchant.password_hash, /^[a-f0-9]{32}:[a-f0-9]{128}$/);
    const aKey = await makeKey(a.cookie);
    const bKey = await makeKey(b.cookie);
    assert.match(aKey.key, /^sk_test_[\w-]{43}$/);
    const { rows: [stored] } = await db.query('SELECT token_hash FROM api_keys WHERE id=$1', [aKey.id]);
    assert.equal(stored.token_hash, digest(aKey.key));
    const [listed] = await (await request('/dashboard/v1/api-keys', { cookie: a.cookie })).json();
    assert.equal(listed.prefix, aKey.prefix);
    assert.ok(!('key' in listed) && !('token_hash' in listed));
    assert.equal((await request(`/dashboard/v1/api-keys/${aKey.id}`, { cookie: b.cookie, method: 'DELETE' })).status, 404);
    assert.equal((await request('/api/v1/charges', { cookie: a.cookie })).status, 401);

    const endpointResponse = await request('/dashboard/v1/webhook-endpoints', { cookie: a.cookie, body: { url: 'https://example.com/events' } });
    assert.equal(endpointResponse.status, 201);
    const endpoint = await endpointResponse.json();
    assert.match(endpoint.secret, /^whsec_/);
    const body = { amount_cents: 1250, method: 'PIX' };
    const create = (key: string, idempotency: string, data = body, resource = 'charges') =>
      request(`/api/v1/${resource}`, { key, idempotency, body: data });
    const calls = await Promise.all([create(aKey.key, 'order-1'), create(aKey.key, 'order-1')]);
    assert.deepEqual(calls.map((res) => res.status).sort(), [200, 201]);
    const [first, second] = await Promise.all(calls.map((res) => res.json()));
    assert.equal(first.id, second.id);
    await instance.close();
    instance = await launch();
    const replay = await create(aKey.key, 'order-1');
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).id, first.id);
    assert.equal((await create(aKey.key, 'order-1', { ...body, amount_cents: 1300 })).status, 409);
    assert.equal((await create(aKey.key, 'raw-card', { ...body, card_number: 'not accepted' } as typeof body)).status, 400);
    assert.equal((await create(bKey.key, 'order-1')).status, 201);
    assert.equal((await request(`/api/v1/charges/${first.id}`, { key: bKey.key })).status, 404);
    assert.equal((await request(`/dashboard/v1/charges/${first.id}`, { cookie: b.cookie })).status, 404);
    const ownerDetails = await request(`/dashboard/v1/charges/${first.id}`, { cookie: a.cookie });
    assert.equal((await ownerDetails.json()).idempotency_key, 'order-1');
    const apiDetails = await request(`/api/v1/charges/${first.id}`, { key: aKey.key });
    assert.equal('idempotency_key' in await apiDetails.json(), false);
    const getCheckout = (id: string, outcome?: string) => fetch(`${instance.base}/checkout/${id}`, outcome
      ? { method: 'POST', body: new URLSearchParams({ outcome }) } : undefined);
    assert.match(await (await getCheckout(first.id)).text(), /Simular Pix pago/);
    assert.match(await (await getCheckout(first.id, 'approved')).text(), /Pagamento aprovado/);
    assert.match(await (await getCheckout(first.id, 'declined')).text(), /Pagamento aprovado/);

    const linkResponse = await create(aKey.key, 'link-1', { ...body, method: 'CARD' }, 'payment-links');
    assert.equal(linkResponse.status, 201);
    const link = await linkResponse.json();
    assert.match(await (await getCheckout(link.id)).text(), /Simular aprovação/);
    assert.match(await (await getCheckout(link.id, 'declined')).text(), /Pagamento recusado/);
    const linkDetail = await request(`/api/v1/payment-links/${link.id}`, { key: aKey.key });
    assert.equal((await linkDetail.json()).status, 'declined');
    assert.equal((await request(`/api/v1/charges/${link.id}`, { key: aKey.key })).status, 404);
    const links = await (await request('/api/v1/payment-links?limit=1', { key: aKey.key })).json();
    assert.equal(links.items[0].id, link.id);
    assert.equal(links.next_offset, null);

    const remoteResponse = await create(aKey.key, 'remote', { ...body, method: 'CARD', provider: 'mercado_pago' } as typeof body);
    const unknown = await remoteResponse.json();
    assert.equal(unknown.status, 'unknown');
    assert.equal((await create(aKey.key, 'remote', { ...body, method: 'CARD', provider: 'mercado_pago' } as typeof body)).status, 200);
    assert.equal(providerAttempts, 1);
    await db.query("UPDATE charges SET updated_at = now() - interval '61 seconds' WHERE id=$1", [unknown.id]);
    await reconcileOne(db, { sandbox: sandbox(origin), mercado_pago: remote });
    assert.equal((await (await request(`/api/v1/charges/${unknown.id}`, { key: aKey.key })).json()).status, 'approved');
    assert.equal(providerAttempts, 1);
    const page = await (await request('/api/v1/charges?limit=1', { key: aKey.key })).json();
    assert.equal(page.items.length, 1);
    assert.equal(page.next_offset, 1);
    const next = await (await request('/api/v1/charges?limit=1&offset=1', { key: aKey.key })).json();
    assert.notEqual(next.items[0].id, page.items[0].id);
    assert.equal(next.next_offset, null);

    await db.query('UPDATE webhook_deliveries SET next_attempt_at = now() + interval \'1 hour\'');
    const { rows: [job] } = await db.query('SELECT id FROM webhook_deliveries WHERE endpoint_id = $1 LIMIT 1', [endpoint.id]);
    await db.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1', [job.id]);
    assert.equal(await deliverOne(db, encryptionKey, async (url, payload, signature) => {
      assert.equal(url, endpoint.url);
      const timestamp = Number(signature.match(/^t=(\d+)/)?.[1]);
      assert.equal(signature, signDelivery(endpoint.secret, timestamp, payload));
      return 503;
    }), true);
    const log = () => db.query('SELECT *, next_attempt_at > now() AS scheduled FROM webhook_deliveries WHERE id = $1', [job.id]);
    const [failed] = (await log()).rows;
    assert.equal(failed.attempts, 1);
    assert.equal(failed.last_error, 'HTTP 503');
    assert.equal(failed.scheduled, true);
    assert.equal(await deliverOne(db, encryptionKey), false);
    await db.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1', [job.id]);
    await deliverOne(db, encryptionKey, async () => 204);
    const [delivered] = (await log()).rows;
    assert.equal(delivered.attempts, 2);
    assert.ok(delivered.delivered_at);
    const aLog = await (await request('/dashboard/v1/webhook-deliveries', { cookie: a.cookie })).json();
    assert.ok(aLog.items.some((item: { id: string }) => item.id === job.id));
    assert.deepEqual((await (await request('/dashboard/v1/webhook-deliveries', { cookie: b.cookie })).json()).items, []);
    const resendPath = `/dashboard/v1/webhook-deliveries/${job.id}/resend`;
    assert.equal((await request(resendPath, { key: aKey.key, method: 'POST' })).status, 401);
    assert.equal((await request(resendPath, { cookie: b.cookie, method: 'POST' })).status, 404);
    const resent = await request(resendPath, { cookie: a.cookie, method: 'POST' });
    assert.equal(resent.status, 201);
    const jobCopy = (await resent.json()).id;
    const { rows: [copy] } = await db.query('SELECT payload, attempts, replay_of FROM webhook_deliveries WHERE id = $1', [jobCopy]);
    assert.deepEqual(copy, { payload: delivered.payload, attempts: 0, replay_of: job.id });
    const sends = await Promise.all(Array.from({ length: 10 }, () => request(resendPath, { cookie: a.cookie, method: 'POST' })));
    assert.equal(sends.filter(({ status }) => status === 201).length, 9);
    assert.equal(sends.find(({ status }) => status === 429)?.headers.get('retry-after'), '60');

    const refund = (id: string, idempotency: string, amount?: number, key = aKey.key) =>
      request(`/api/v1/charges/${id}/refunds`, { key, idempotency, body: amount === undefined ? {} : { amount_cents: amount } });
    assert.equal((await refund(first.id, 'refund-a', 800, bKey.key)).status, 404);
    assert.equal((await refund(link.id, 'refund-a', 800)).status, 404);
    const partials = await Promise.all([refund(first.id, 'refund-a', 800), refund(first.id, 'refund-b', 800)]);
    assert.deepEqual(partials.map(({ status }) => status).sort(), [201, 409]);
    const successfulKey = partials[0].status === 201 ? 'refund-a' : 'refund-b';
    const partial = await partials.find(({ status }) => status === 201)!.json();
    assert.deepEqual(await (await refund(first.id, successfulKey, 800)).json(), partial);
    assert.equal((await refund(first.id, successfulKey, 801)).status, 409);
    assert.equal((await (await request(`/api/v1/charges/${first.id}`, { key: aKey.key })).json()).status, 'partially_refunded');
    assert.equal((await (await refund(first.id, 'remainder')).json()).amount_cents, 450);
    assert.equal((await refund(first.id, 'nothing-left')).status, 409);
    const final = await (await request(`/dashboard/v1/charges/${first.id}`, { cookie: a.cookie })).json();
    assert.equal(final.status, 'refunded');
    assert.equal(final.refunded_cents, 1250);
    const types = final.events.map((event: { type: string }) => event.type);
    assert.deepEqual(types.filter((type: string) => !type.startsWith('webhook_')),
      ['created', 'provider_submitted', 'pending', 'paid', 'refunded', 'refunded']);
    assert.ok(types.includes('webhook_delivered') && types.includes('webhook_failed'));
    const { rows: [refundEvents] } = await db.query(`
      SELECT count(*)::int AS count FROM webhook_deliveries
      WHERE endpoint_id = $1 AND payload::jsonb ->> 'type' = 'charge.refunded'`, [endpoint.id]);
    assert.equal(refundEvents.count, 2);

    const customerResponse = await request('/api/v1/customers', {
      key: aKey.key, body: { name: 'Ada', email: 'ADA@example.com', document: '1234' },
    });
    assert.equal(customerResponse.status, 201);
    const customer = await customerResponse.json();
    assert.equal(customer.email, 'ada@example.com');
    assert.deepEqual((await (await request('/api/v1/customers', { key: aKey.key })).json()).items, [customer]);
    assert.deepEqual((await (await request('/api/v1/customers', { key: bKey.key })).json()).items, []);
    assert.equal((await request(`/api/v1/customers/${customer.id}`, { key: bKey.key })).status, 404);
    const connected = { ...body, customer_id: customer.id };
    assert.equal((await create(bKey.key, 'cust', connected)).status, 404);
    const forCustomer = await (await create(aKey.key, 'cust', connected)).json();
    assert.equal(forCustomer.customer_id, customer.id);
    assert.equal((await refund(forCustomer.id, 'not-paid', 1)).status, 409);
    await getCheckout(forCustomer.id, 'approved');
    assert.equal((await create(aKey.key, 'cust-link', connected, 'payment-links')).status, 201);
    const customerDetail = await (await request(`/api/v1/customers/${customer.id}?limit=1`, { key: aKey.key })).json();
    assert.deepEqual(customerDetail.totals, { count: 2, paid_cents: '1250', refunded_cents: '0' });
    assert.equal(customerDetail.charges.items[0].kind, 'payment_link');
    assert.equal(customerDetail.charges.next_offset, 1);
    assert.equal((await request(`/dashboard/v1/webhook-endpoints/${endpoint.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 204);
    assert.equal((await request(resendPath, { cookie: a.cookie, method: 'POST' })).status, 409);
    assert.equal((await request(`/dashboard/v1/api-keys/${aKey.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 204);
    assert.equal((await request('/api/v1/charges', { key: aKey.key })).status, 401);
    assert.equal((await request('/dashboard/v1/logout', { cookie: a.cookie, method: 'POST' })).status, 204);
    assert.equal((await request('/dashboard/v1/me', { cookie: a.cookie })).status, 401);
  } finally {
    await instance.close();
  }
});
