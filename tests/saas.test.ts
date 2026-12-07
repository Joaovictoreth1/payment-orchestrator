import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';
import { digest } from '../backend/auth.ts';
import { expireCatalogCheckoutOne, reconcileOne } from '../backend/charges.ts';
import { runCsvExport } from '../backend/csv-exports.ts';
import { migrate, openDatabase, transaction } from '../backend/db.ts';
import { sendMailOne, type MailSender } from '../backend/email.ts';
import { invoiceLink, hostedInvoicePath, queueOverdueInvoice } from '../backend/invoices.ts';
import { MercadoPago, sandbox } from '../backend/providers.ts';
import { reconcileRefundOne } from '../backend/refunds.ts';
import { createSaasServer } from '../backend/saas.ts';
import { billSubscriptionOne } from '../backend/subscriptions.ts';
import { parseTrustProxy } from '../backend/trusted-proxy.ts';
import { deliverOne, queueEvent, signDelivery } from '../backend/webhooks.ts';

test('an unavailable database fails readiness but not liveness', async (t) => {
  const db = openDatabase('postgresql://localhost/unused');
  await db.end();
  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const server = createSaasServer({
    db, baseUrl, encryptionKey, providers: { sandbox: sandbox(baseUrl, encryptionKey) },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `${baseUrl}:${address.port}`;
  const health = await fetch(url + '/health');
  assert.equal(health.status, 503);
  assert.deepEqual(await health.json(), { status: 'not_ready' });
  const live = await fetch(url + '/live');
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { status: 'ok' });
});

const connection = process.env.TEST_DATABASE_URL;
test('readiness returns 503 before the container deadline when the pool is busy', { skip: !connection }, async (t) => {
  const db = new pg.Pool({ connectionString: connection, max: 1, connectionTimeoutMillis: 5_000 });
  t.after(() => db.end());
  const client = await db.connect();
  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const server = createSaasServer({
    db, baseUrl, encryptionKey, providers: { sandbox: sandbox(baseUrl, encryptionKey) },
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const probe = () => fetch(`${baseUrl}:${address.port}/health`, { signal: AbortSignal.timeout(2_000) });
    const results = await Promise.all([probe(), probe()]);
    for (const response of results) {
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { status: 'not_ready' });
    }
    assert.equal(db.waitingCount, 1);
  } finally {
    client.release();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('PostgreSQL merchant API, hosted checkout, idempotency, and merchant webhooks', { skip: !connection }, async (t) => {
  const schema = `saas_test_${randomUUID().replaceAll('-', '')}`;
  const admin = openDatabase(connection!);
  const url = new URL(connection!);
  url.searchParams.set('options', [url.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' '));
  const db = openDatabase(url.href);
  const replicaDb = openDatabase(url.href);
  t.after(async () => {
    try {
      await Promise.all([db.end(), replicaDb.end()]);
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  await migrate(db);
  const encryptionKey = randomBytes(32);
  let providerAttempts = 0;
  const refundRequests: { method: string | undefined; path: string; key: string | null; amount?: number }[] = [];
  const adapter = new MercadoPago('TEST-example', 'https://example.com', async (input, options) => {
    const path = new URL(String(input)).pathname;
    const key = new Headers(options?.headers).get('x-idempotency-key');
    refundRequests.push({ method: options?.method, path, key,
      ...(options?.body ? JSON.parse(String(options.body)) : {}) });
    if (refundRequests.length === 1) throw new Error('timed out after submit');
    if (refundRequests.length === 2) return Response.json({ id: 101, payment_id: 42, amount: 10, status: 'rejected' });
    if (refundRequests.length === 3) return Response.json({ id: 102, payment_id: 42, amount: 12.5, status: 'pending' });
    return Response.json({ id: 102, payment_id: 42, amount: 12.5, status: 'approved' });
  });
  const remote = {
    async create() { providerAttempts++; throw new Error('timeout'); },
    async reconcile() { return { status: 'approved' as const, provider_id: '42' }; },
    refund: adapter.refund.bind(adapter),
    reconcileRefund: adapter.reconcileRefund.bind(adapter),
  };
  const origin = 'http://127.0.0.1';
  const launch = async (pool = db, trustProxy?: ReturnType<typeof parseTrustProxy>,
    sendWebhookSample?: Parameters<typeof createSaasServer>[0]['sendWebhookSample']) => {
    const server = createSaasServer({
      db: pool, encryptionKey, providers: { sandbox: sandbox(origin, encryptionKey), mercado_pago: remote }, baseUrl: origin, trustProxy, sendWebhookSample,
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
    const merchants = new Map<string, string>();
    function request(path: string, options: { body?: object; cookie?: string; key?: string; idempotency?: string; method?: string } = {}, base = instance.base) {
      const { body, cookie, key, idempotency, method } = options;
      return fetch(base + path, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(cookie && merchants.has(cookie) ? { 'X-Merchant-Id': merchants.get(cookie)! } : {}),
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
        },
        body: body && JSON.stringify(body),
      });
    }
    const health = await request('/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
    async function signup() {
      const credentials = { email: `${randomUUID()}@example.com`, password: 'only a test password' };
      const response = await request('/dashboard/v1/signup', { body: credentials });
      assert.equal(response.status, 201);
      assert.match(response.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
      const cookie = response.headers.get('set-cookie')!.split(';')[0];
      const { id } = await response.json();
      merchants.set(cookie, id);
      return { credentials, cookie, id };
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
    const { rows: [merchant] } = await db.query('SELECT password_hash FROM users WHERE id=$1', [a.id]);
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
    const malformedEmail = 'lojista@exemplo..com';
    const invalidSignup = await request('/dashboard/v1/signup', { body: { ...a.credentials, email: malformedEmail } });
    const invalidPix = await request('/api/v1/charges', { key: aKey.key, idempotency: 'invalid-email',
      body: { ...body, provider: 'mercado_pago', payer_email: malformedEmail } });
    assert.deepEqual([invalidSignup.status, invalidPix.status], [400, 400]);
    assert.equal(providerAttempts, 0);
    const create = (key: string, idempotency: string, data = body, resource = 'charges') =>
      request(`/api/v1/${resource}`, { key, idempotency, body: data });
    const replica = await launch(replicaDb);
    t.after(replica.close);
    const calls = await Promise.all([
      create(aKey.key, 'order-1'),
      request('/api/v1/charges', { key: aKey.key, idempotency: 'order-1', body }, replica.base),
    ]);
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
    const { checkout_url: checkoutUrl, ...details } = await apiDetails.json();
    assert.equal('idempotency_key' in details, false);
    const getCheckout = (url: string, outcome?: string) => fetch(instance.base + new URL(url, instance.base).pathname, outcome
      ? { method: 'POST', body: new URLSearchParams({ outcome }) } : undefined);
    const readKey = await (await request('/dashboard/v1/api-keys', { cookie: a.cookie, body: { name: 'Read-only', scopes: ['read'] } })).json();
    const readDetails = await (await request(`/api/v1/charges/${first.id}`, { key: readKey.key })).json();
    assert.equal((await getCheckout('/checkout/' + readDetails.id, 'approved')).status, 404);
    assert.equal(readDetails.checkout_url, null);
    const readList = await (await request('/api/v1/charges', { key: readKey.key })).json();
    assert.equal(readList.items.find((item: { id: string }) => item.id === first.id).checkout_url, null);
    assert.match(await (await getCheckout(checkoutUrl)).text(), /Simular Pix pago/);
    assert.match(await (await getCheckout(checkoutUrl, 'approved')).text(), /Pagamento aprovado/);
    assert.match(await (await getCheckout(checkoutUrl, 'declined')).text(), /Pagamento aprovado/);

    const linkResponse = await create(aKey.key, 'link-1', { ...body, method: 'CARD' }, 'payment-links');
    assert.equal(linkResponse.status, 201);
    const link = await linkResponse.json();
    assert.equal((await getCheckout(checkoutUrl.replace(first.id, link.id), 'approved')).status, 404);
    assert.match(await (await getCheckout(link.checkout_url)).text(), /Simular aprovação/);
    assert.match(await (await getCheckout(link.checkout_url, 'declined')).text(), /Pagamento recusado/);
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
    await reconcileOne(db, { sandbox: sandbox(origin, encryptionKey), mercado_pago: remote }, encryptionKey, origin);
    assert.equal((await (await request(`/api/v1/charges/${unknown.id}`, { key: aKey.key })).json()).status, 'approved');
    assert.equal(providerAttempts, 1);
    const page = await (await request('/api/v1/charges?limit=1', { key: aKey.key })).json();
    assert.equal(page.items.length, 1);
    assert.equal(page.next_offset, 1);
    const next = await (await request('/api/v1/charges?limit=1&offset=1', { key: aKey.key })).json();
    assert.notEqual(next.items[0].id, page.items[0].id);
    assert.equal(next.next_offset, null);

    await db.query("UPDATE webhook_deliveries SET next_attempt_at = now() + interval '1 hour' WHERE endpoint_id = $1", [endpoint.id]);
    const { rows: jobs } = await db.query<{ id: string }>(`
      SELECT id FROM webhook_deliveries WHERE endpoint_id = $1 AND charge_id = $2 AND payload::jsonb ->> 'type' = 'charge.created'`,
    [endpoint.id, first.id]);
    assert.equal(jobs.length, 1);
    const [job] = jobs;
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
    const [resent, duplicate] = await Promise.all([
      request(resendPath, { cookie: a.cookie, method: 'POST' }), request(resendPath, { cookie: a.cookie, method: 'POST' }),
    ]).then((responses) => responses.sort((a, b) => b.status - a.status));
    assert.equal(resent.status, 201);
    const jobCopy = (await resent.json()).id;
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).id, jobCopy);
    const fromCopy = await request(`/dashboard/v1/webhook-deliveries/${jobCopy}/resend`, { cookie: a.cookie, method: 'POST' });
    assert.equal(fromCopy.status, 200);
    assert.equal((await fromCopy.json()).id, jobCopy);
    const { rows: [copy] } = await db.query('SELECT payload, attempts, replay_of FROM webhook_deliveries WHERE id = $1', [jobCopy]);
    assert.deepEqual(copy, { payload: delivered.payload, attempts: 0, replay_of: job.id });
    await db.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1', [jobCopy]);
    assert.equal(await deliverOne(db, encryptionKey, async () => 204), true);
    assert.equal((await request(resendPath, { cookie: a.cookie, method: 'POST' })).status, 201);
    const distinct = await Promise.all(Array.from({ length: 9 }, (_, index) => create(aKey.key, `replay-test-${index}`)));
    assert.ok(distinct.every(({ status }) => status === 201));
    const { rows: replaySources } = await db.query<{ id: string }>(`
      SELECT d.id FROM webhook_deliveries d JOIN charges c ON c.id = d.charge_id
      JOIN idempotency_keys i ON i.merchant_id = c.merchant_id AND i.charge_id = c.id
      WHERE d.endpoint_id = $1 AND i.key LIKE 'replay-test-%' AND d.payload::jsonb ->> 'type' = 'charge.created'`, [endpoint.id]);
    const sends = await Promise.all(replaySources.map(({ id }) =>
      request(`/dashboard/v1/webhook-deliveries/${id}/resend`, { cookie: a.cookie, method: 'POST' })));
    assert.equal(sends.filter(({ status }) => status === 201).length, 8);
    assert.equal(sends.find(({ status }) => status === 429)?.headers.get('retry-after'), '60');

    const refund = (id: string, idempotency: string, amount?: number, key = aKey.key) =>
      request(`/api/v1/charges/${id}/refunds`, { key, idempotency, body: amount === undefined ? {} : { amount_cents: amount } });
    assert.equal((await refund(first.id, 'refund-a', 800, bKey.key)).status, 404);
    assert.equal((await refund(link.id, 'refund-a', 800)).status, 404);
    const dashboardRefund = (idempotency?: string) => request(`/dashboard/v1/charges/${first.id}/refunds`, {
      cookie: a.cookie, idempotency, body: { amount_cents: 800 },
    });
    assert.equal((await dashboardRefund()).status, 400);
    const partials = await Promise.all([refund(first.id, 'refund-a', 800), refund(first.id, 'refund-b', 800)]);
    assert.deepEqual(partials.map(({ status }) => status).sort(), [201, 409]);
    const successfulKey = partials[0].status === 201 ? 'refund-a' : 'refund-b';
    const partial = await partials.find(({ status }) => status === 201)!.json();
    assert.deepEqual(await (await refund(first.id, successfulKey, 800)).json(), partial);
    const replays = await Promise.all([dashboardRefund(successfulKey), dashboardRefund(successfulKey)]);
    for (const replay of replays) {
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), partial);
    }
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

    const pendingResponse = await refund(unknown.id, 'timeout-refund', 1000);
    assert.equal(pendingResponse.status, 202);
    const pendingRefund = await pendingResponse.json();
    assert.equal((await refund(unknown.id, 'exceeds-after-timeout', 251)).status, 409);
    const workerProviders = { sandbox: sandbox(origin, encryptionKey), mercado_pago: remote };
    const markDue = (id: string) => db.query('UPDATE refunds SET next_reconcile_at = now() WHERE id = $1', [id]);
    await markDue(pendingRefund.id);
    const claims = await Promise.all([reconcileRefundOne(db, workerProviders), reconcileRefundOne(db, workerProviders)]);
    assert.deepEqual(claims.sort(), [false, true]);
    assert.deepEqual(refundRequests.slice(0, 2), Array.from({ length: 2 }, () => ({
      method: 'POST', path: '/v1/payments/42/refunds', key: pendingRefund.id, amount: 10,
    })));
    const rejectedResponse = await refund(unknown.id, 'timeout-refund', 1000);
    assert.equal(rejectedResponse.status, 200);
    assert.equal((await rejectedResponse.json()).status, 'failed');
    const knownResponse = await refund(unknown.id, 'refund-after-rejection');
    assert.equal(knownResponse.status, 202);
    const knownRefund = await knownResponse.json();
    assert.equal(knownRefund.amount_cents, 1250);
    await markDue(knownRefund.id);
    assert.equal(await reconcileRefundOne(db, workerProviders), true);
    assert.deepEqual(refundRequests[3], { method: 'GET', path: '/v1/payments/42/refunds/102', key: null });
    assert.equal(await reconcileRefundOne(db, workerProviders), false);
    const reconciled = await (await request(`/dashboard/v1/charges/${unknown.id}`, { cookie: a.cookie })).json();
    assert.equal(reconciled.status, 'refunded');
    assert.equal(reconciled.refunded_cents, 1250);
    assert.equal(reconciled.events.filter((event: { type: string }) => event.type === 'refunded').length, 1);
    const { rows: [emissions] } = await db.query(`
      SELECT count(*)::int AS count FROM webhook_deliveries
      WHERE endpoint_id = $1 AND charge_id = $2 AND payload::jsonb ->> 'type' = 'charge.refunded'`, [endpoint.id, unknown.id]);
    assert.equal(emissions.count, 1);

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
    assert.equal((await create(bKey.key, 'cust-link', connected, 'payment-links')).status, 404);
    const forCustomer = await (await create(aKey.key, 'cust', connected)).json();
    assert.equal(forCustomer.customer_id, customer.id);
    assert.equal((await refund(forCustomer.id, 'not-paid', 1)).status, 409);
    await getCheckout(forCustomer.checkout_url, 'approved');
    assert.equal((await create(aKey.key, 'cust-link', connected, 'payment-links')).status, 201);
    const customerDetail = await (await request(`/api/v1/customers/${customer.id}?limit=1`, { key: aKey.key })).json();
    assert.deepEqual(customerDetail.totals, { count: 2, paid_cents: '1250', refunded_cents: '0' });
    assert.equal(customerDetail.charges.items[0].kind, 'payment_link');
    assert.equal(customerDetail.charges.next_offset, 1);
    const readHistory = await (await request(`/api/v1/customers/${customer.id}`, { key: readKey.key })).json();
    assert.equal(readHistory.charges.items.length, 2);
    assert(readHistory.charges.items.every((item: { checkout_url: string | null }) => item.checkout_url === null));
    await t.test('catalog keeps scoped writes, stable replays, and tenant isolation', async () => {
      const createProduct = (name: string, key = aKey.key) => request('/api/v1/catalog-products', {
        key, body: { name }, idempotency: 'product',
      });
      const results = await Promise.all([createProduct('Tote'), createProduct('Tote')]);
      assert.deepEqual(results.map((response) => response.status).sort(), [200, 201]);
      const [product, replay] = await Promise.all(results.map((response) => response.json()));
      assert.deepEqual(replay, product);
      assert.equal((await createProduct('Other')).status, 409);
      assert.equal((await createProduct('Tote', readKey.key)).status, 403);
      const createPrice = (currency: string, key = aKey.key) => request('/api/v1/catalog-prices', {
        key, body: { product_id: product.id, amount_cents: 1250, currency }, idempotency: currency,
      });
      assert.equal((await createPrice('USD', bKey.key)).status, 404);
      assert.equal((await createPrice('GBP')).status, 400);
      for (const currency of ['BRL', 'USD', 'EUR']) {
        const response = await createPrice(currency);
        assert.equal(response.status, 201);
        const price = await response.json();
        assert.equal(price.currency, currency);
        assert.equal((await request(`/api/v1/catalog-prices/${price.id}`, { key: bKey.key })).status, 404);
      }
      const productPath = `/api/v1/catalog-products/${product.id}`;
      assert.equal((await request(productPath, { key: bKey.key, method: 'DELETE' })).status, 404);
      const writeKeyResponse = await request('/dashboard/v1/api-keys', {
        cookie: a.cookie, body: { name: 'Catalog writer', scopes: ['catalog:write'] },
      });
      assert.equal(writeKeyResponse.status, 201);
      const writeKey = (await writeKeyResponse.json()).key;
      assert.equal((await request(productPath, { key: writeKey })).status, 403);
      for (let i = 0; i < 2; i++) {
        assert.equal((await request(productPath, { key: writeKey, method: 'DELETE' })).status, 204);
      }
      assert.ok((await (await request(productPath, { key: readKey.key })).json()).archived_at);
      assert.equal((await createPrice('USD')).status, 200);
      assert.equal((await request('/api/v1/catalog-prices', {
        key: aKey.key, body: { product_id: product.id, amount_cents: 500, currency: 'USD' }, idempotency: 'late',
      })).status, 404);
      const page = await (await request('/api/v1/catalog-prices?limit=1', { key: readKey.key })).json();
      assert.equal(page.items.length, 1);
      assert.equal(page.next_offset, 1);
      const { rows } = await db.query(`
        SELECT action FROM audit_log WHERE merchant_id = $1 AND target_id = $2 ORDER BY action
      `, [a.id, product.id]);
      assert.deepEqual(rows.map(({ action }) => action), ['catalog.product.archived', 'catalog.product.created']);
      const { rows: deliveries } = await db.query(`
        SELECT payload::jsonb->>'type' AS type FROM webhook_deliveries
        WHERE endpoint_id = $1 AND payload::jsonb->'data'->>'id' = $2 AND charge_id IS NULL ORDER BY type
      `, [endpoint.id, product.id]);
      assert.deepEqual(deliveries.map(({ type }) => type), ['catalog.product.archived', 'catalog.product.created']);
    });
    await t.test('saved test cards reject card data and isolate token charges by merchant', async () => {
      const path = '/api/v1/saved-cards';
      const input = { customer_id: customer.id, fixture: 'visa' };
      const createCard = (key = aKey.key, body = input) => request(path, { key, body, idempotency: 'test-card' });
      assert.equal((await createCard(bKey.key)).status, 404);
      assert.equal((await createCard(readKey.key)).status, 403);
      assert.equal((await createCard(aKey.key, { ...input, fixture: 'unknown' })).status, 400);
      assert.equal((await createCard(aKey.key, Object.assign({}, input, { card_number: '4242424242424242' }))).status, 400);
      const responses = await Promise.all([createCard(), createCard()]);
      assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
      const [card, duplicate] = await Promise.all(responses.map((response) => response.json()));
      assert.deepEqual(card, duplicate);
      assert.equal(card.last4, '4242');
      assert.equal((await createCard(aKey.key, { ...input, fixture: 'mastercard' })).status, 409);
      const list = `${path}?customer_id=${customer.id}`;
      assert.deepEqual((await (await request(list, { key: bKey.key })).json()).items, []);
      assert.deepEqual((await (await request(list, { key: readKey.key })).json()).items, [card]);
      const cardPath = `${path}/${card.id}`;
      const charge = (key = aKey.key, amount_cents = 2400, idempotency = 'charge-card') =>
        request(`${cardPath}/charges`, { key, body: { amount_cents }, idempotency });
      assert.equal((await charge(bKey.key)).status, 404);
      assert.equal((await charge(readKey.key)).status, 403);
      const charges = await Promise.all([charge(), charge()]);
      assert.deepEqual(charges.map(({ status }) => status).sort(), [200, 201]);
      const [paid, replay] = await Promise.all(charges.map((response) => response.json()));
      assert.deepEqual(paid, replay);
      assert.equal(paid.status, 'approved');
      assert.equal(paid.provider, 'sandbox');
      assert.equal(paid.customer_id, customer.id);
      assert.equal(paid.checkout_url, null);
      const entries = await db.query('SELECT amount_cents FROM balance_entries WHERE merchant_id = $1 AND charge_id = $2 AND kind = $3',
        [a.id, paid.id, 'capture']);
      assert.deepEqual(entries.rows, [{ amount_cents: 2400 }]);
      assert.equal((await charge(aKey.key, 2500)).status, 409);
      assert.equal((await request(cardPath, { key: bKey.key, method: 'DELETE' })).status, 404);
      assert.equal((await request(cardPath, { key: aKey.key, method: 'DELETE' })).status, 204);
      assert.equal((await charge(aKey.key, 2400, 'after-revocation')).status, 409);
      assert.equal((await charge()).status, 200);
    });
    await t.test('settlement converts merchant ledger entries, balances, and payouts without mixing currencies', async () => {
      const account = await signup();
      const accountKey = (await makeKey(account.cookie)).key;
      const settings = '/dashboard/v1/settlement-settings';
      const update = (currency: string) => request(settings, { method: 'PUT', cookie: account.cookie, body: { currency } });
      assert.equal((await update('GBP')).status, 400);
      assert.equal((await update('EUR')).status, 200);
      assert.equal((await update('USD')).status, 200);
      assert.deepEqual(await (await request(settings, { cookie: a.cookie })).json().then(({ currency }) => currency), 'BRL');
      assert.equal((await request('/api/v1/settlement-settings', { key: accountKey })).status, 404);
      await db.query("UPDATE merchant_members SET role = 'admin' WHERE merchant_id = $1 AND user_id = $1", [account.id]);
      assert.equal((await update('BRL')).status, 403);
      await db.query("UPDATE merchant_members SET role = 'owner' WHERE merchant_id = $1 AND user_id = $1", [account.id]);

      const product = await (await request('/api/v1/catalog-products', { key: accountKey, idempotency: randomUUID(),
        body: { name: 'Settlement fixture' } })).json();
      const price = await (await request('/api/v1/catalog-prices', { key: accountKey, idempotency: randomUUID(),
        body: { product_id: product.id, amount_cents: 100, currency: 'EUR' } })).json();
      const cart = await request('/api/v1/checkout-sessions', { key: accountKey, idempotency: randomUUID(),
        body: { method: 'CARD', line_items: [{ price_id: price.id, quantity: 1 }] } });
      assert.equal(cart.status, 201);
      const session = await cart.json();
      assert.deepEqual([session.settlement_currency, session.settlement_amount_cents], ['USD', 110]);
      assert.equal((await update('EUR')).status, 409);
      await getCheckout(session.checkout_url, 'approved');
      const invoice = await request(`/api/v1/invoices/${session.charge_id}`, { key: accountKey });
      assert.equal(invoice.status, 200);
      const pdf = await invoice.text();
      assert.match(pdf, /Conversao cambial: EUR 1\.00 -> BRL 5\.50 -> USD 1\.10/);
      assert.match(pdf, /Taxa de cambio: 1 EUR = BRL 5\.50; 1 USD = BRL 5\.00/);
      assert.doesNotMatch(pdf, /Desconto promocional/);
      const lookup = async () => (await request('/api/v1/balance', { key: accountKey })).json();
      assert.deepEqual(await lookup(), { available_cents: '0', pending_cents: '110', currency: 'USD' });
      const rows = await (await request('/api/v1/balance-entries', { key: accountKey })).json();
      assert.deepEqual(rows.items.map(({ amount_cents, counter_cents, currency }: Record<string, unknown>) =>
        [amount_cents, counter_cents, currency]), [[110, -110, 'USD']]);
      await db.query("UPDATE sandbox_ledger_settings SET settle_seconds = 0");
      try {
        const payment = await (await request('/api/v1/charges', { key: accountKey, idempotency: randomUUID(),
          body: { method: 'PIX', amount_cents: 500 } })).json();
        await getCheckout(payment.checkout_url, 'approved');
      } finally {
        await db.query("UPDATE sandbox_ledger_settings SET settle_seconds = 86400");
      }
      const paid = await request('/api/v1/payouts', { key: accountKey, idempotency: randomUUID(), body: { amount_cents: 41 } });
      assert.equal(paid.status, 201);
      assert.equal((await paid.json()).currency, 'USD');
      assert.deepEqual(await lookup(), { available_cents: '59', pending_cents: '110', currency: 'USD' });
    });
    await t.test('checkout snapshots multiple active prices and creates one sandbox charge', async () => {
      const createLine = async (name: string, amount_cents: number, currency = 'BRL') => {
        const productResponse = await request('/api/v1/catalog-products', {
          key: aKey.key, idempotency: randomUUID(), body: { name },
        });
        assert.equal(productResponse.status, 201);
        const product = await productResponse.json();
        const response = await request('/api/v1/catalog-prices', {
          key: aKey.key, idempotency: randomUUID(), body: { product_id: product.id, amount_cents, currency },
        });
        assert.equal(response.status, 201);
        return { price: await response.json(), product };
      };
      const [first, second, foreign, euro] = await Promise.all([
        createLine('<Tote>', 1250), createLine('Pin', 500), createLine('USD price', 100, 'USD'), createLine('EUR price', 101, 'EUR'),
      ]);
      const line_items = [{ price_id: first.price.id, quantity: 2 }, { price_id: second.price.id, quantity: 1 }];
      const createCart = (key = aKey.key, items = line_items, idempotency = 'cart') => request('/api/v1/checkout-sessions', {
        key, idempotency, body: { method: 'CARD', line_items: items },
      });
      assert.equal((await createCart(bKey.key)).status, 404);
      assert.equal((await createCart(readKey.key)).status, 403);
      assert.equal((await createCart(aKey.key, [line_items[0], line_items[0]])).status, 400);
      const usdItems = [{ price_id: foreign.price.id, quantity: 1 }];
      assert.equal((await createCart(aKey.key, [...line_items, ...usdItems])).status, 400);
      assert.equal((await request('/api/v1/checkout-sessions', {
        key: aKey.key, idempotency: 'invalid-pix', body: { method: 'PIX', line_items: usdItems },
      })).status, 400);
      const responses = await Promise.all([createCart(), createCart()]);
      assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
      const [cart, replay] = await Promise.all(responses.map((response) => response.json()));
      assert.deepEqual(cart, replay);
      assert.equal(cart.amount_cents, 3000);
      assert.equal(cart.line_items.length, 2);
      assert.equal((await createCart(aKey.key, line_items.slice(1))).status, 409);
      const cartPath = `/api/v1/checkout-sessions/${cart.id}`;
      assert.equal((await request(cartPath, { key: bKey.key })).status, 404);
      assert.equal((await (await request(cartPath, { key: readKey.key })).json()).checkout_url, null);
      assert.equal((await request(`/api/v1/catalog-products/${first.product.id}`, { key: aKey.key, method: 'DELETE' })).status, 204);
      assert.equal((await createCart(aKey.key, line_items, 'archived-cart')).status, 404);
      const checkoutPath = new URL(cart.checkout_url).pathname;
      const checkout = await request(checkoutPath);
      assert.equal(checkout.status, 200);
      assert.match(await checkout.text(), /2 × &lt;Tote&gt;.*1 × Pin/);
      await getCheckout(cart.checkout_url, 'approved');
      const paid = await (await request(cartPath, { key: aKey.key })).json();
      assert.equal(paid.status, 'approved');
      assert.equal(paid.checkout_url, null);
      for (const [price, currency, amount, rate, settlement] of [
        [foreign.price, 'USD', 100, 500, 500], [euro.price, 'EUR', 101, 550, 556],
      ] as const) {
        const items = [{ price_id: price.id, quantity: 1 }];
        const response = await createCart(aKey.key, items, currency);
        assert.equal(response.status, 201);
        const session = await response.json();
        assert.deepEqual([session.currency, session.amount_cents, session.brl_cents_per_unit,
          session.settlement_currency, session.settlement_amount_cents], [currency, amount, rate, 'BRL', settlement]);
        const retry = await createCart(aKey.key, items, currency);
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), session);
        await getCheckout(session.checkout_url, 'approved');
        const statement = await request('/api/v1/balance-entries', { key: aKey.key });
        assert.equal(statement.status, 200);
        const { items: entries } = await statement.json();
        assert.equal(entries.find((entry: { charge_id: string; kind: string }) =>
          entry.charge_id === session.charge_id && entry.kind === 'capture')?.amount_cents, settlement);
      }
    });
    await t.test('taxed quotes and catalog prices keep tax in source currency on invoices', async () => {
      const quoteBody = { customer_id: customer.id, description: 'Taxed quote', amount_cents: 1000,
        tax_rate: { mode: 'exclusive', basis_points: 2500 } };
      const quoteKey = randomUUID();
      const quoteRequest = (key: string, body = quoteBody) => request('/api/v1/quotes', { key, body, idempotency: quoteKey });
      assert.equal((await quoteRequest(readKey.key)).status, 403);
      assert.equal((await quoteRequest(bKey.key)).status, 404);
      const response = await quoteRequest(aKey.key);
      assert.equal(response.status, 201);
      const quote = await response.json();
      assert.deepEqual([quote.net_cents, quote.tax_cents, quote.total_cents], [1000, 250, 1250]);
      assert.equal((await quoteRequest(aKey.key, { ...quoteBody, tax_rate: { mode: 'inclusive', basis_points: 2500 } })).status, 409);
      const converted = await request(`/api/v1/quotes/${quote.id}/convert`, { key: aKey.key, method: 'POST' });
      assert.equal(converted.status, 201);
      const { charge_id } = await converted.json();
      const charge = await (await request(`/api/v1/charges/${charge_id}`, { key: aKey.key })).json();
      assert.equal(charge.amount_cents, 1250);
      await getCheckout(charge.checkout_url, 'approved');
      assert.match(await (await request(`/api/v1/invoices/${charge_id}`, { key: aKey.key })).text(), /Imposto: BRL 2\.50/);
      assert.equal((await request(`/api/v1/invoices/${charge_id}`, { key: bKey.key })).status, 404);

      const product = await (await request('/api/v1/catalog-products', {
        key: aKey.key, idempotency: randomUUID(), body: { name: 'Taxed cart' },
      })).json();
      const makePrice = (mode: string) => request('/api/v1/catalog-prices', {
        key: aKey.key, idempotency: randomUUID(), body: { product_id: product.id, amount_cents: 125, currency: 'USD',
          tax_rate: { mode, basis_points: 2500 } },
      });
      assert.equal((await makePrice('wrong')).status, 400);
      const priceResponse = await makePrice('inclusive');
      assert.equal(priceResponse.status, 201);
      const price = await priceResponse.json();
      const cart = await request('/api/v1/checkout-sessions', { key: aKey.key, idempotency: randomUUID(),
        body: { method: 'CARD', line_items: [{ price_id: price.id, quantity: 2 }] } });
      assert.equal(cart.status, 201);
      const session = await cart.json();
      assert.deepEqual([session.amount_cents, session.tax_cents, session.settlement_amount_cents], [250, 50, 1250]);
      await getCheckout(session.checkout_url, 'approved');
      assert.match(await (await request(`/api/v1/invoices/${session.charge_id}`, { key: aKey.key })).text(), /Imposto: USD 0\.50/);
    });
    await t.test('catalog payment links reserve inventory across replicas and release it on decline or expiry', async (context) => {
      const server = await launch();
      context.after(server.close);
      const second = await launch(replicaDb);
      context.after(second.close);
      const key = (await makeKey(a.cookie)).key;
      const post = (path: string, body: object, token = key, idempotency: string = randomUUID()) =>
        request(`/api/v1/${path}`, { key: token, idempotency, body }, server.base);
      const product = await (await post('catalog-products', { name: 'Limited bundle' })).json();
      const price = async (amount: number) => (await post('catalog-prices', {
        product_id: product.id, amount_cents: amount, currency: 'BRL',
      })).json();
      const [first, extra] = await Promise.all([price(500), price(200)]);
      const input = { name: 'Weekend bundle', method: 'CARD', inventory_limit: 1,
        line_items: [{ price_id: first.id, quantity: 2 }, { price_id: extra.id, quantity: 1 }] };
      const idempotency = randomUUID();
      const create = (token: string) => post('catalog-payment-links', input, token, idempotency);
      assert.equal((await create(readKey.key)).status, 403);
      assert.equal((await create(bKey.key)).status, 404);
      const created = await create(key);
      assert.equal(created.status, 201);
      const link = await created.json();
      assert.equal((await create(key)).status, 200);
      assert.equal((await post('catalog-payment-links', { ...input, inventory_limit: 2 }, key, idempotency)).status, 409);
      const list = (token: string) => request('/api/v1/catalog-payment-links', { key: token }, server.base).then((res) => res.json());
      assert.deepEqual((await list(bKey.key)).items, []);
      assert.equal((await list(readKey.key)).items.find((row: { id: string }) => row.id === link.id).url, null);
      const path = new URL(link.url).pathname;
      assert.equal((await fetch(server.base + path.replace(/\.[^.]+$/, '.invalid'))).status, 404);
      assert.equal((await fetch(server.base + path)).headers.get('referrer-policy'), 'strict-origin');
      assert.equal((await fetch(server.base + path, {
        method: 'POST', headers: { Origin: 'https://other.invalid' }, body: new URLSearchParams({ attempt: randomUUID() }),
      })).status, 403);
      const redeem = (attempt: string = randomUUID(), base = server.base) => fetch(base + path, {
        method: 'POST', redirect: 'manual', body: new URLSearchParams({ attempt }),
      });
      const attempts = await Promise.all([server.base, second.base].map(async (base) => {
        const attempt = randomUUID();
        return { attempt, response: await redeem(attempt, base) };
      }));
      assert.deepEqual(attempts.map(({ response }) => response.status).sort(), [303, 409]);
      const winner = attempts.find(({ response }) => response.status === 303)!;
      const location = winner.response.headers.get('location')!;
      assert.equal((await redeem(winner.attempt)).headers.get('location'), location);
      const checkout = new URL(location).pathname;
      const outcome = (url: string, value: string) => fetch(server.base + url, {
        method: 'POST', body: new URLSearchParams({ outcome: value }),
      });
      assert.match(await (await fetch(server.base + checkout + '?lang=en')).text(), /R\$12\.00/);
      await outcome(checkout, 'declined');
      await outcome(checkout, 'declined');
      const remaining = async () => (await list(key)).items.find((row: { id: string }) => row.id === link.id).remaining;
      assert.equal(await remaining(), 1);
      const held = await redeem();
      assert.equal(held.status, 303);
      const heldPath = new URL(held.headers.get('location')!).pathname;
      await db.query("UPDATE catalog_link_reservations SET expires_at = now() - interval '1 second' WHERE link_id = $1 AND released_at IS NULL", [link.id]);
      await Promise.all([expireCatalogCheckoutOne(db, encryptionKey, origin), outcome(heldPath, 'approved')]);
      assert.match(await (await fetch(server.base + heldPath + '?lang=en')).text(), /Payment expired/);
      assert.equal(await remaining(), 1);
      const sale = await redeem();
      assert.equal(sale.status, 303);
      await outcome(new URL(sale.headers.get('location')!).pathname, 'approved');
      assert.equal(await remaining(), 0);
      assert.equal((await redeem()).status, 409);
      const remove = (token: string) => request(`/api/v1/catalog-payment-links/${link.id}`, { key: token, method: 'DELETE' }, server.base);
      assert.equal((await remove(bKey.key)).status, 404);
      assert.equal((await remove(key)).status, 204);
      assert.equal((await fetch(server.base + path)).status, 404);
    });
    await t.test('checkout promotion codes reserve one redemption per customer and release declines', async (context) => {
      const server = await launch();
      context.after(server.close);
      const key = (await makeKey(a.cookie)).key;
      const post = (resource: string, body: object, token = key, idempotency: string = randomUUID()) =>
        request(`/api/v1/${resource}`, { key: token, idempotency, body }, server.base);
      const couponResponse = await post('coupons', { code: 'PROMOBASE', kind: 'percent', value: 25, max_redemptions: 2 });
      assert.equal(couponResponse.status, 201);
      const coupon = await couponResponse.json();
      const input = { coupon_id: coupon.id, code: 'SAVE25', per_customer_limit: 1 };
      const promoKey = randomUUID();
      assert.equal((await post('promotion-codes', input, bKey.key)).status, 404);
      assert.equal((await post('promotion-codes', input, readKey.key)).status, 403);
      const added = await post('promotion-codes', input, key, promoKey);
      assert.equal(added.status, 201);
      const promotion = await added.json();
      assert.equal((await post('promotion-codes', input, key, promoKey)).status, 200);
      assert.equal((await post('promotion-codes', { ...input, per_customer_limit: 2 }, key, promoKey)).status, 409);
      assert.equal((await request(`/api/v1/promotion-codes/${promotion.id}`, { key: bKey.key, method: 'DELETE' }, server.base)).status, 404);

      const product = await (await post('catalog-products', { name: 'Promoted item' })).json();
      const price = await (await post('catalog-prices', { product_id: product.id, amount_cents: 801, currency: 'EUR' })).json();
      const cart = { method: 'CARD', line_items: [{ price_id: price.id, quantity: 1 }], promotion_code: 'save25', customer_id: customer.id };
      const checkout = (idempotency = randomUUID()) => post('checkout-sessions', cart, key, idempotency);
      assert.equal((await post('checkout-sessions', { ...cart, customer_id: randomUUID() })).status, 404);
      assert.equal((await post('checkout-sessions', cart, readKey.key)).status, 403);
      const attempts = await Promise.all([randomUUID(), randomUUID()].map(async (id) => ({ id, response: await checkout(id) })));
      assert.deepEqual(attempts.map(({ response }) => response.status).sort(), [201, 409]);
      const winner = attempts.find(({ response }) => response.status === 201)!;
      const session = await winner.response.json();
      assert.deepEqual([session.amount_cents, session.discount_cents, session.settlement_amount_cents], [601, 200, 3306]);
      assert.equal((await checkout(winner.id)).status, 200);
      const signed = server.base + new URL(session.checkout_url).pathname;
      assert.match(await (await fetch(signed)).text(), /Desconto promocional/);
      const hosted = await request(`/api/v1/invoices/${session.charge_id}/hosted`, { key, method: 'POST' }, server.base);
      assert.equal(hosted.status, 201);
      const invoicePath = new URL((await hosted.json()).url).pathname;
      const html = await (await request(invoicePath + '?lang=en', {}, server.base)).text();
      assert.match(html, /Promotion discount: EUR -2\.00/);
      assert.match(html, /FX conversion: EUR 6\.01 → BRL 33\.06/);
      assert.match(html, /FX rate: 1 EUR = BRL 5\.50/);
      const pdf = await (await request(invoicePath + '/pdf', {}, server.base)).text();
      assert.match(pdf, /Desconto promocional: EUR -2\.00/);
      assert.match(pdf, /Conversao cambial: EUR 6\.01 -> BRL 33\.06/);
      assert.match(pdf, /Taxa de cambio: 1 EUR = BRL 5\.50/);
      for (let i = 0; i < 2; i++) await fetch(signed, { method: 'POST', body: new URLSearchParams({ outcome: 'declined' }) });
      const counter = async () => (await db.query('SELECT redeemed FROM coupons WHERE id = $1', [coupon.id])).rows[0].redeemed;
      assert.equal(await counter(), 0);
      assert.equal((await checkout()).status, 201);
      assert.equal(await counter(), 1);
      const alternate = await post('promotion-codes', { ...input, code: 'ALTERNATE' });
      assert.equal(alternate.status, 201);
      const other = { ...cart, promotion_code: 'ALTERNATE' };
      assert.equal((await post('checkout-sessions', other)).status, 201);
      assert.equal(await counter(), 2);
      assert.equal((await checkout()).status, 409);
      assert.equal((await request(`/api/v1/promotion-codes/${promotion.id}`, { key, method: 'DELETE' }, server.base)).status, 204);
      assert.equal((await checkout()).status, 409);
    });
    await t.test('quote conversion consumes credits once and issues the sandbox invoice', async () => {
      const createBilling = (resource: string, amount_cents: number, idempotency: string, key = aKey.key) =>
        request(`/api/v1/${resource}`, { key, idempotency, body: { customer_id: customer.id, amount_cents, description: 'Sandbox consulting' } });
      assert.equal((await createBilling('credit-notes', 1600, 'note', bKey.key)).status, 404);
      assert.equal((await createBilling('credit-notes', 1600, 'note', readKey.key)).status, 403);
      const note = await createBilling('credit-notes', 1600, 'note');
      assert.equal(note.status, 201);
      assert.equal((await createBilling('credit-notes', 1700, 'note')).status, 409);
      const response = await createBilling('quotes', 1200, 'quote');
      assert.equal(response.status, 201);
      const quote = await response.json();
      const convert = (id: string, key = aKey.key) =>
        request(`/api/v1/quotes/${id}/convert`, { key, method: 'POST' });
      assert.equal((await convert(quote.id, bKey.key)).status, 404);
      assert.equal((await convert(quote.id, readKey.key)).status, 403);
      const results = await Promise.all([convert(quote.id), convert(quote.id)]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [200, 201]);
      const [covered, replay] = await Promise.all(results.map((item) => item.json()));
      assert.deepEqual(covered, replay);
      assert.equal(covered.credit_cents, 1200);
      assert.match(covered.invoice_number, /^\d+$/);
      const next = await (await createBilling('quotes', 900, 'quote-2')).json();
      const partial = await (await convert(next.id)).json();
      assert.equal(partial.credit_cents, 400);
      assert.equal(partial.invoice_number, null);
      const payment = await (await request(`/api/v1/charges/${partial.charge_id}`, { key: aKey.key })).json();
      assert.equal(payment.amount_cents, 500);
      await getCheckout(payment.checkout_url, 'approved');
      const invoiced = await (await convert(next.id)).json();
      assert.match(invoiced.invoice_number, /^\d+$/);
      const notes = await (await request('/api/v1/credit-notes', { key: aKey.key })).json();
      assert.equal(notes.items[0].remaining_cents, 0);
    });
    await t.test('customer credits reserve against standalone charges and subscription periods', async (context) => {
      const creditServer = await launch();
      context.after(creditServer.close);
      const merchantKey = (await makeKey(a.cookie)).key;
      const creditRequest = (path: string, options: Parameters<typeof request>[1] = {}) => request(path, options, creditServer.base);
      const issue = await creditRequest('/api/v1/credit-notes', { key: merchantKey, idempotency: randomUUID(),
        body: { customer_id: customer.id, amount_cents: 650, description: 'Shared customer credit' } });
      assert.equal(issue.status, 201);
      const note = await issue.json();
      const remaining = async () => (await db.query('SELECT remaining_cents FROM credit_notes WHERE id = $1', [note.id])).rows[0].remaining_cents;
      const creditKey = randomUUID();
      const create = (key: string, idempotency = creditKey, amount_cents = 1000) => creditRequest('/api/v1/charges', { key, idempotency,
        body: { amount_cents, method: 'PIX', customer_id: customer.id, apply_credit: true } });
      assert.equal((await create(bKey.key)).status, 404);
      assert.equal((await create(readKey.key)).status, 403);
      const first = await create(merchantKey);
      assert.equal(first.status, 201);
      const charge = await first.json();
      assert.deepEqual([charge.amount_cents, charge.credit_cents, await remaining()], [350, 650, 0]);
      assert.equal((await create(merchantKey)).status, 200);
      assert.equal((await create(merchantKey, creditKey, 1001)).status, 409);
      await getCheckout(charge.checkout_url, 'declined');
      await getCheckout(charge.checkout_url, 'declined');
      assert.equal(await remaining(), 650);

      const plan = await (await creditRequest('/api/v1/plans', { key: merchantKey,
        body: { name: 'Credit plan', amount_cents: 600, interval: 'month' } })).json();
      const subscribe = (key: string) => creditRequest('/api/v1/subscriptions', { key,
        body: { plan_id: plan.id, customer_id: customer.id, apply_credit: true } });
      assert.equal((await subscribe(bKey.key)).status, 404);
      assert.equal((await subscribe(readKey.key)).status, 403);
      const created = await subscribe(merchantKey);
      assert.equal(created.status, 201);
      const subscription = await created.json();
      assert.equal(subscription.apply_credit, true);
      assert.equal(await billSubscriptionOne(db, instance.base, encryptionKey), true);
      const current = await (await creditRequest(`/api/v1/subscriptions/${subscription.id}`, { key: merchantKey })).json();
      const paid = await (await creditRequest(`/api/v1/charges/${current.current_charge_id}`, { key: merchantKey })).json();
      assert.deepEqual([paid.status, paid.amount_cents, paid.credit_cents, await remaining()], ['approved', 0, 600, 50]);
      const final = await create(merchantKey, randomUUID(), 50);
      assert.equal(final.status, 201);
      const covered = await final.json();
      assert.deepEqual([covered.status, covered.amount_cents, covered.credit_cents, await remaining()], ['approved', 0, 50, 0]);
    });
    await t.test('declining a partially credited quote restores only its reserved credits once', async () => {
      const createBilling = async (resource: string, amount_cents: number) => {
        const response = await request(`/api/v1/${resource}`, {
          key: aKey.key, idempotency: randomUUID(), body: { customer_id: customer.id, amount_cents, description: 'Decline test' },
        });
        assert.equal(response.status, 201);
        return response.json();
      };
      const notes = await Promise.all([createBilling('credit-notes', 100), createBilling('credit-notes', 200)]);
      const quote = await createBilling('quotes', 400);
      const convertPath = `/api/v1/quotes/${quote.id}/convert`;
      const convert = () => request(convertPath, { key: aKey.key, method: 'POST' });
      assert.equal((await request(convertPath, { key: bKey.key, method: 'POST' })).status, 404);
      assert.equal((await request(convertPath, { key: readKey.key, method: 'POST' })).status, 403);
      const converted = await (await convert()).json();
      assert.equal(converted.credit_cents, 300);
      const payment = await (await request(`/api/v1/charges/${converted.charge_id}`, { key: aKey.key })).json();
      assert.equal(payment.amount_cents, 100);
      const attempts = await Promise.all([getCheckout(payment.checkout_url, 'declined'), getCheckout(payment.checkout_url, 'declined')]);
      assert.ok(attempts.every((response) => response.status === 200));
      const response = await request('/api/v1/credit-notes', { key: aKey.key });
      const { items } = await response.json();
      for (const note of notes) {
        assert.equal(items.find((item: { id: string }) => item.id === note.id)?.remaining_cents, note.amount_cents);
      }
      const replay = await convert();
      assert.equal(replay.status, 200);
      const declined = await replay.json();
      assert.equal(declined.charge_id, converted.charge_id);
      assert.equal(declined.credit_cents, 0);
      const replacement = await createBilling('quotes', 300);
      const reused = await (await request(`/api/v1/quotes/${replacement.id}/convert`, { key: aKey.key, method: 'POST' })).json();
      assert.equal(reused.credit_cents, 300);
      assert.ok(reused.invoice_number);
    });
    await t.test('hosted invoices protect tenant access and queue a single overdue reminder', async () => {
      const payment = await (await create(aKey.key, randomUUID(), connected)).json();
      const path = `invoices/${payment.id}/hosted`;
      const host = (prefix: string, auth: { cookie?: string; key?: string }) =>
        request(`/${prefix}/v1/${path}`, { ...auth, method: 'POST' });
      assert.equal((await host('api', { key: bKey.key })).status, 404);
      assert.equal((await host('api', { key: readKey.key })).status, 403);
      assert.equal((await host('dashboard', { cookie: b.cookie })).status, 404);
      const viewer = await signup();
      await db.query("INSERT INTO merchant_members VALUES ($1, $2, 'viewer')", [a.id, viewer.id]);
      await db.query('UPDATE sessions SET merchant_id = $1 WHERE user_id = $2', [a.id, viewer.id]);
      merchants.set(viewer.cookie, a.id);
      assert.equal((await host('dashboard', { cookie: viewer.cookie })).status, 403);
      const created = await host('api', { key: aKey.key });
      assert.equal(created.status, 201);
      const hosted = await created.json();
      const hostedPath = new URL(hosted.url).pathname;
      const replay = await host('dashboard', { cookie: a.cookie });
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).due_at, hosted.due_at);
      assert.match(await (await request(hostedPath + '?lang=en')).text(), /Pay in sandbox/);
      assert.equal((await request(hostedPath + 'x')).status, 404);
      assert.equal((await request(hostedPath.replace(payment.id, first.id))).status, 404);
      const expired = invoiceLink(instance.base, encryptionKey, payment.id, Date.now() - 31 * 86400000, hostedInvoicePath);
      assert.equal((await request(new URL(expired).pathname)).status, 404);
      const pdf = await request(hostedPath + '/pdf');
      assert.equal(pdf.headers.get('content-type'), 'application/pdf');
      assert.match(await pdf.text(), /^%PDF-1\.4/);
      assert.equal(await queueOverdueInvoice(db, instance.base, encryptionKey), false);
      await db.query("UPDATE hosted_invoices SET due_at = now() - interval '1 hour' WHERE merchant_id = $1 AND charge_id = $2", [a.id, payment.id]);
      const results = await Promise.all([queueOverdueInvoice(db, instance.base, encryptionKey),
        queueOverdueInvoice(replicaDb, instance.base, encryptionKey)]);
      assert.deepEqual(results.sort(), [false, true]);
      const mail: Parameters<MailSender>[0][] = [];
      for (let i = 0; i < 10; i++) {
        const result = await sendMailOne(db, encryptionKey, async (message) => { mail.push(message); });
        if (!result) break;
      }
      const reminders = mail.filter(({ subject }) => subject.includes('Overdue sandbox invoice'));
      assert.equal(reminders.length, 1);
      assert.equal(reminders[0].to, customer.email);
      const reminderUrl = new URL(reminders[0].text.split('\n')[1]);
      assert.match(await (await request(reminderUrl.pathname + '?lang=en')).text(), /Pay in sandbox/);
      assert.ok(reminderUrl.pathname.includes(payment.id));
      await getCheckout(payment.checkout_url, 'approved');
      const paid = await (await request(hostedPath + '?lang=en')).text();
      assert.match(paid, /Payment approved/);
      assert.doesNotMatch(paid, /Pay in sandbox/);
    });
    await t.test('scheduled CSV applies saved method and merchant filters', async () => {
      const path = '/dashboard/v1/csv-schedules';
      const options = { cookie: a.cookie, idempotency: 'daily-pix', body: { name: 'Pix diário', method: 'PIX', cadence: 'daily' } };
      const scheduled = await request(path, options);
      assert.equal(scheduled.status, 201);
      const schedule = await scheduled.json();
      assert.equal((await request(path, options)).status, 200);
      assert.equal((await request(path, { ...options, body: { ...options.body, cadence: 'weekly' } })).status, 409);
      assert.equal(await runCsvExport(db), false);
      const { rows: [time] } = await db.query('UPDATE csv_schedules SET next_at = now() WHERE id = $1 RETURNING next_at', [schedule.id]);
      assert.deepEqual((await Promise.all([runCsvExport(db), runCsvExport(db)])).sort(), [false, true]);
      const files = (await (await request('/dashboard/v1/csv-exports', { cookie: a.cookie })).json()).items;
      assert.equal(files.length, 1);
      assert.equal(files[0].schedule_id, schedule.id);
      assert.equal(files[0].scheduled_at, time.next_at.toISOString());
      const filePath = `/dashboard/v1/csv-exports/${files[0].id}`;
      assert.equal((await request(filePath, { cookie: b.cookie })).status, 404);
      const file = await request(filePath, { cookie: a.cookie });
      assert.match(file.headers.get('content-type')!, /^text\/csv/);
      const [header, ...lines] = (await file.text()).trimEnd().split('\r\n');
      assert.equal(header, 'id,method,status,amount_cents,created_at');
      assert.ok(lines.some((line) => line.startsWith(first.id + ',')));
      const { rows: allowed } = await db.query(`
        SELECT id FROM charges WHERE merchant_id = $1 AND provider = 'sandbox' AND method = 'PIX'
        AND created_at >= $2::timestamptz - interval '24 hours' AND created_at < $2
      `, [a.id, time.next_at]);
      assert.deepEqual(lines.map((line) => line.split(',')[0]).sort(), allowed.map(({ id }) => id).sort());
      assert.equal((await request(`${path}/${schedule.id}`, { cookie: b.cookie, method: 'DELETE' })).status, 404);
      assert.equal((await request(`${path}/${schedule.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 204);
      await db.query('UPDATE csv_schedules SET next_at = now() WHERE id = $1', [schedule.id]);
      assert.equal(await runCsvExport(db), false);
    });
    assert.equal((await request(`/dashboard/v1/webhook-endpoints/${endpoint.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 204);
    await t.test('webhook filters and rotation preserve merchant boundaries and overlapping signatures', async (webhooks) => {
      const created = await request('/dashboard/v1/webhook-endpoints', {
        cookie: a.cookie, body: { url: 'https://example.com/filtered', event_types: ['charge.created'] },
      });
      assert.equal(created.status, 201);
      const filtered = await created.json();
      const root = `/dashboard/v1/webhook-endpoints/${filtered.id}`;
      const filters = (cookie: string, types: string[]) =>
        request(root + '/filters', { cookie, method: 'PUT', body: { event_types: types } });
      const rotate = (cookie: string) => request(root + '/rotate-secret', { cookie, body: { overlap_seconds: 60 } });
      assert.equal((await filters(b.cookie, [])).status, 404);
      assert.equal((await rotate(b.cookie)).status, 404);
      const viewer = await signup();
      await db.query("INSERT INTO merchant_members VALUES ($1, $2, 'viewer')", [a.id, viewer.id]);
      await db.query('UPDATE sessions SET merchant_id = $1 WHERE user_id = $2', [a.id, viewer.id]);
      merchants.set(viewer.cookie, a.id);
      assert.equal((await filters(viewer.cookie, [])).status, 403);
      assert.equal((await rotate(viewer.cookie)).status, 403);
      assert.equal((await filters(a.cookie, ['charge.*'])).status, 400);
      const updates = await Promise.all([rotate(a.cookie), rotate(a.cookie)]);
      assert.deepEqual(updates.map((response) => response.status).sort(), [200, 409]);
      const rotation = await updates.find((response) => response.ok)!.json();
      let outgoing = 0;
      const sampleServer = await launch(db, undefined, async (url, payload, signature, previous) => {
        outgoing++;
        assert.equal(url, 'https://example.com/filtered');
        const sample = JSON.parse(payload);
        assert.equal(sample.type, 'custom.sandbox_sample');
        assert.equal(sample.test, true);
        assert.deepEqual(Object.keys(sample.data).sort(), ['id', 'sandbox']);
        const timestamp = Number(signature.split(',')[0].slice(2));
        assert.equal(signDelivery(rotation.secret, timestamp, payload), signature);
        assert.equal(signDelivery(filtered.secret, timestamp, payload), previous);
        return { status: 418, body: '<test>', truncated: true };
      });
      try {
        const testKey = randomUUID();
        const sample = (cookie: string, idempotency = testKey, event_type = 'custom.sandbox_sample') =>
          request(root + '/test', { cookie, body: { event_type }, idempotency }, sampleServer.base);
        assert.equal((await sample(b.cookie)).status, 404);
        assert.equal((await sample(viewer.cookie)).status, 403);
        assert.equal((await sample(a.cookie, testKey, 'charge.*')).status, 400);
        const first = await sample(a.cookie);
        assert.equal(first.status, 200);
        const result = await first.json();
        assert.deepEqual(result, { id: result.id, status: 418, body: '<test>', truncated: true });
        assert.deepEqual(await (await sample(a.cookie)).json(), result);
        assert.equal((await sample(a.cookie, testKey, 'charge.created')).status, 409);
        for (let i = 0; i < 4; i++) assert.equal((await sample(a.cookie, randomUUID())).status, 200);
        assert.equal((await sample(a.cookie, randomUUID())).status, 429);
        assert.equal(outgoing, 5);
        assert.equal((await db.query("SELECT 1 FROM audit_log WHERE action = 'webhook.test_sent' AND target_id = $1",
          [filtered.id])).rowCount, 5);
        assert.equal((await db.query('SELECT 1 FROM webhook_deliveries WHERE endpoint_id = $1', [filtered.id])).rowCount, 0);
      } finally {
        await sampleServer.close();
      }
      assert.notEqual(rotation.secret, filtered.secret);
      const first = await (await create(aKey.key, randomUUID())).json();
      await getCheckout(first.checkout_url, 'approved');
      const events = await db.query("SELECT payload::jsonb ->> 'type' AS type FROM webhook_deliveries WHERE endpoint_id = $1", [filtered.id]);
      assert.deepEqual(events.rows, [{ type: 'charge.created' }]);
      assert.equal(await deliverOne(db, encryptionKey, async (_url, payload, signature, previous) => {
        const at = Number(signature.match(/^t=(\d+)/)?.[1]);
        assert.equal(signature, signDelivery(rotation.secret, at, payload));
        assert.equal(previous, signDelivery(filtered.secret, at, payload));
        return 204;
      }), true);
      assert.equal((await db.query('SELECT last_status FROM webhook_deliveries WHERE endpoint_id = $1', [filtered.id])).rows[0].last_status, 204);
      const update = await filters(a.cookie, ['charge.updated']);
      assert.equal(update.status, 200);
      await db.query("UPDATE webhook_endpoints SET previous_secret_until = now() - interval '1 second' WHERE id = $1", [filtered.id]);
      const next = await (await create(aKey.key, randomUUID())).json();
      await getCheckout(next.checkout_url, 'approved');
      assert.equal(await deliverOne(db, encryptionKey, async (_url, payload, signature, previous) => {
        assert.equal(JSON.parse(payload).type, 'charge.updated');
        const at = Number(signature.match(/^t=(\d+)/)?.[1]);
        assert.equal(signature, signDelivery(rotation.secret, at, payload));
        assert.equal(previous, undefined);
        return 204;
      }), true);
      assert.equal((await db.query('SELECT count(*)::int AS count FROM webhook_deliveries WHERE endpoint_id = $1 AND last_status = 204', [filtered.id])).rows[0].count, 2);
      const listed = await (await request('/api/v1/webhook-endpoints', { key: aKey.key })).json();
      const item = listed.find(({ id }: { id: string }) => id === filtered.id);
      assert.deepEqual(item.event_types, ['charge.updated']);
      assert.ok(!('secret' in item) && !('previous_secret_ciphertext' in item));

      await webhooks.test('consecutive webhook failures pause only that endpoint and alert its operators', async () => {
        assert.equal(item.failure_limit, 10);
        assert.equal(item.consecutive_failures, 0);
        const limit = (cookie: string, failure_limit: number) =>
          request(root + '/failure-limit', { cookie, method: 'PUT', body: { failure_limit } });
        const enable = (cookie: string) => request(root + '/re-enable', { cookie, method: 'POST' });
        assert.equal((await limit(b.cookie, 2)).status, 404);
        assert.equal((await limit(viewer.cookie, 2)).status, 403);
        for (const invalid of [0, 1.5, 101]) assert.equal((await limit(a.cookie, invalid)).status, 400);
        assert.equal((await enable(a.cookie)).status, 404);
        assert.equal((await limit(a.cookie, 2)).status, 200);
        const eventType = 'integration.health';
        assert.equal((await filters(a.cookie, [eventType])).status, 200);
        const enqueue = () => transaction(db, (client) => queueEvent(client, a.id, eventType, { id: randomUUID() }, null));
        const read = async () => (await (await request('/dashboard/v1/webhook-endpoints', { cookie: a.cookie })).json())
          .find((row: { id: string }) => row.id === filtered.id);
        const drainOne = (status: number) => deliverOne(db, encryptionKey, async () => status);
        const retryNow = () => db.query(`UPDATE webhook_deliveries SET next_attempt_at = now()
          WHERE endpoint_id = $1 AND delivered_at IS NULL`, [filtered.id]);

        await enqueue();
        assert.equal(await drainOne(503), true);
        assert.equal((await read()).consecutive_failures, 1);
        await retryNow();
        assert.equal(await drainOne(204), true);
        assert.equal((await read()).consecutive_failures, 0);

        await enqueue();
        await enqueue();
        assert.equal(await drainOne(503), true);
        await enqueue();
        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<number>();
        const inFlight = deliverOne(db, encryptionKey, async () => {
          entered.resolve();
          return finish.promise;
        });
        try {
          await Promise.race([entered.promise, inFlight.then(() => assert.fail('Expected a pending delivery'))]);
          assert.equal(await deliverOne(replicaDb, encryptionKey, async () => {
            assert.fail('Another replica sent to the same endpoint concurrently');
          }), false);
        } finally {
          finish.resolve(429);
          assert.equal(await inFlight, true);
        }
        const blocked = await read();
        assert.equal(blocked.consecutive_failures, 2);
        assert.equal(blocked.auto_disabled, true);
        assert.ok(blocked.disabled_at);
        await retryNow();
        assert.equal(await drainOne(204), false);
        const pending = () => db.query('SELECT 1 FROM webhook_deliveries WHERE endpoint_id = $1 AND delivered_at IS NULL', [filtered.id]);
        const pendingBefore = (await pending()).rowCount;
        await enqueue();
        assert.equal((await pending()).rowCount, pendingBefore);

        const alerts = async (cookie: string) => (await (await request('/dashboard/v1/notifications?limit=100', { cookie })).json())
          .items.filter((row: { event_type: string }) => row.event_type === 'webhook.auto_disabled');
        assert.equal((await alerts(a.cookie)).length, 1);
        assert.equal((await alerts(a.cookie))[0].target_id, filtered.id);
        assert.deepEqual(await alerts(b.cookie), []);
        assert.deepEqual(await alerts(viewer.cookie), []);
        assert.equal((await enable(b.cookie)).status, 404);
        assert.equal((await enable(viewer.cookie)).status, 403);
        const enabled = await enable(a.cookie);
        assert.equal(enabled.status, 200);
        const restored = await enabled.json();
        assert.equal(restored.consecutive_failures, 0);
        assert.equal(restored.disabled_at, null);
        assert.equal(restored.auto_disabled, false);
        assert.equal(await drainOne(204), true);
        assert.equal((await pending()).rowCount, pendingBefore! - 1);
        const history = await db.query(`SELECT action, actor_kind FROM audit_log WHERE target_id = $1
          AND action IN ('webhook.failure_limit_updated','webhook.auto_disabled','webhook.re_enabled') ORDER BY id`, [filtered.id]);
        assert.deepEqual(history.rows, [
          { action: 'webhook.failure_limit_updated', actor_kind: 'user' },
          { action: 'webhook.auto_disabled', actor_kind: 'system' },
          { action: 'webhook.re_enabled', actor_kind: 'user' },
        ]);
        assert.equal((await request(root, { cookie: a.cookie, method: 'DELETE' })).status, 204);
        assert.equal((await enable(a.cookie)).status, 404);
      });
    });
    await t.test('request logs use route templates and are isolated by merchant', async () => {
      const response = await request(`/api/v1/customers/${customer.id}?secret=not-logged`, { key: aKey.key });
      assert.equal(response.status, 200);
      const requestId = response.headers.get('x-request-id');
      const path = '/dashboard/v1/api-request-logs';
      const readLogs = async (cookie: string) => {
        const result = await request(path, { cookie });
        assert.equal(result.status, 200);
        return (await result.json()).items as { id: string; method: string; status: number; route: string; duration_ms: number }[];
      };
      let entry: Awaited<ReturnType<typeof readLogs>>[number] | undefined;
      for (let i = 0; i < 30 && !entry; i++) {
        entry = (await readLogs(a.cookie)).find(({ id }) => id === requestId);
      }
      assert.ok(entry);
      assert.equal(entry.method, 'GET');
      assert.equal(entry.status, 200);
      assert.equal(entry.route, '/api/v1/customers/{id}');
      assert.ok(entry.duration_ms >= 0);
      assert.equal((await readLogs(b.cookie)).some(({ id }) => id === requestId), false);
      assert.equal((await request(path, { key: aKey.key })).status, 401);
      await db.query('UPDATE merchant_members SET role = $1 WHERE user_id = $2 AND merchant_id = $3', ['viewer', b.id, b.id]);
      assert.equal((await request(path, { cookie: b.cookie })).status, 403);
    });
    await t.test('usage and team activity are scoped to the merchant and restricted to writers', async () => {
      const fresh = await makeKey(a.cookie);
      const ownUsage = `/dashboard/v1/api-keys/${fresh.id}/usage`;
      const activity = '/dashboard/v1/team-activity';
      assert.equal((await request(ownUsage, { cookie: b.cookie })).status, 403);
      assert.equal((await request(activity, { cookie: b.cookie })).status, 403);
      assert.equal((await request(`/dashboard/v1/api-keys/${bKey.id}/usage`, { cookie: a.cookie })).status, 404);
      assert.equal((await request('/api/v1/team-activity', { key: aKey.key })).status, 404);
      const invite = await request('/dashboard/v1/invites', {
        cookie: a.cookie, body: { email: `${randomUUID()}@example.com`, role: 'viewer' },
      });
      assert.equal(invite.status, 201);
      const invited = await invite.json();
      const { items: entries } = await (await request(activity, { cookie: a.cookie })).json();
      assert.equal(entries[0].action, 'member.invited');
      assert.equal(entries[0].target_id, invited.id);
      assert.equal(entries[0].actor_email, a.credentials.email);
      assert.equal('ip' in entries[0], false);
      await db.query("UPDATE merchant_members SET role = 'admin' WHERE merchant_id = $1 AND user_id = $1", [b.id]);
      assert.deepEqual((await (await request(activity, { cookie: b.cookie })).json()).items, []);
      const [found, missing] = await Promise.all([
        request(`/api/v1/customers/${customer.id}`, { key: fresh.key }),
        request(`/api/v1/customers/${randomUUID()}`, { key: fresh.key }),
      ]);
      assert.deepEqual([found.status, missing.status], [200, 404]);
      let days: { requests: number; errors: number }[] = [];
      for (let i = 0; i < 30; i++) {
        const usage = await request(ownUsage, { cookie: a.cookie });
        assert.equal(usage.status, 200);
        days = (await usage.json()).days;
        if (days.reduce((sum, day) => sum + day.requests, 0) === 2) break;
      }
      assert.equal(days.length, 30);
      assert.equal(days.reduce((sum, day) => sum + day.requests, 0), 2);
      assert.equal(days.reduce((sum, day) => sum + day.errors, 0), 1);
      await db.query("UPDATE merchant_members SET role = 'viewer' WHERE merchant_id = $1 AND user_id = $1", [b.id]);
    });
    assert.equal((await request(resendPath, { cookie: a.cookie, method: 'POST' })).status, 409);
    await t.test('notifications honor personal preferences and isolate users and merchants', async () => {
      const list = async (cookie: string) => {
        const response = await request('/dashboard/v1/notifications', { cookie });
        assert.equal(response.status, 200);
        return (await response.json()).items as { id: string; target_id: string; read_at: string | null }[];
      };
      const settings = { payments: false, billing: true, catalog: false };
      const update = await request('/dashboard/v1/notification-preferences', { method: 'PUT', cookie: b.cookie, body: settings });
      assert.equal(update.status, 200);
      assert.deepEqual(await update.json(), settings);
      const create = async (key: string) => {
        const response = await request('/api/v1/catalog-products', { key, body: { name: 'Notification product' }, idempotency: randomUUID() });
        assert.equal(response.status, 201);
        return (await response.json()).id;
      };
      const [aProduct, bProduct] = await Promise.all([create(aKey.key), create(bKey.key)]);
      const entry = (await list(a.cookie)).find(({ target_id }) => target_id === aProduct);
      assert.ok(entry);
      assert.equal(entry.read_at, null);
      assert.equal((await list(b.cookie)).some(({ target_id }) => target_id === aProduct || target_id === bProduct), false);
      const path = `/dashboard/v1/notifications/${entry.id}/read`;
      assert.equal((await request(path, { method: 'PUT', cookie: b.cookie })).status, 404);
      await db.query("INSERT INTO merchant_members VALUES ($1, $2, 'viewer')", [a.id, b.id]);
      await db.query('UPDATE sessions SET merchant_id = $1 WHERE user_id = $2', [a.id, b.id]);
      merchants.set(b.cookie, a.id);
      assert.equal((await request(path, { method: 'PUT', cookie: b.cookie })).status, 404);
      const sharedProduct = await create(aKey.key);
      const shared = (await list(b.cookie)).find(({ target_id }) => target_id === sharedProduct);
      assert.ok(shared);
      const sharedPath = `/dashboard/v1/notifications/${shared.id}/read`;
      assert.equal((await request(sharedPath, { method: 'PUT', cookie: b.cookie })).status, 204);
      const readAt = (await list(b.cookie)).find(({ id }) => id === shared.id)?.read_at;
      assert.ok(readAt);
      assert.equal((await request(sharedPath, { method: 'PUT', cookie: b.cookie })).status, 204);
      assert.equal((await list(b.cookie)).find(({ id }) => id === shared.id)?.read_at, readAt);
      assert.equal((await list(a.cookie)).find(({ id }) => id === shared.id)?.read_at, null);
    });
    await t.test('API key networks enforce CIDRs and use only trusted proxy attribution', async (t) => {
      const [direct, proxied] = await Promise.all([launch(), launch(db, parseTrustProxy('127.0.0.1/32'))]);
      t.after(() => Promise.all([direct.close(), proxied.close()]));
      const make = (ip_allowlist: string[]) => request('/dashboard/v1/api-keys', {
        cookie: a.cookie, body: { name: 'CIDR test', scopes: ['read'], ip_allowlist },
      }, direct.base);
      assert.equal((await make(['0.0.0.0/0'])).status, 400);
      const response = await make(['2001:db8:10::1/48', '192.0.2.17/24', '192.0.2.1/24']);
      assert.equal(response.status, 201);
      const key = await response.json();
      assert.deepEqual(key.ip_allowlist, ['192.0.2.0/24', '2001:db8:10::/48']);
      const customers = (base: string, ip: string) => fetch(base + '/api/v1/customers', {
        headers: { Authorization: 'Bearer ' + key.key, 'X-Forwarded-For': ip },
      });
      const rejected = await customers(direct.base, '192.0.2.17');
      assert.equal(rejected.status, 403);
      assert.equal((await rejected.json()).code, 'ip_not_allowed');
      assert.equal((await customers(proxied.base, '192.0.2.17')).status, 200);
      assert.equal((await customers(proxied.base, '2001:db8:10::1')).status, 200);
      assert.equal((await customers(proxied.base, '2001:db8:11::1')).status, 403);
      assert.equal((await customers(proxied.base, '192.0.2.17, 198.51.100.3')).status, 403);
      const edit = (cookie: string, id: string, ip_allowlist: string[]) => request(`/dashboard/v1/api-keys/${id}/ip-allowlist`,
        { cookie, body: { ip_allowlist }, method: 'PUT' }, direct.base);
      assert.equal((await edit(a.cookie, bKey.id, [])).status, 404);
      assert.equal((await edit(b.cookie, key.id, [])).status, 403);
      assert.equal((await edit(a.cookie, key.id, ['127.0.0.1/32'])).status, 200);
      assert.equal((await edit(a.cookie, key.id, ['127.0.0.1/32'])).status, 200);
      assert.equal((await customers(direct.base, '2001:db8:11::1')).status, 200);
      const auditRows = await db.query('SELECT action FROM audit_log WHERE merchant_id = $1 AND target_id = $2 ORDER BY id', [a.id, key.id]);
      assert.deepEqual(auditRows.rows.map(({ action }) => action), ['key.created', 'key.ip_allowlist_updated', 'key.ip_allowlist_updated']);
    });
    await t.test('signed sandbox card challenges require completion and settle once', async (t) => {
      const checkoutServer = await launch();
      t.after(() => checkoutServer.close());
      const api = (path: string, options: Parameters<typeof request>[1]) => request(path, options, checkoutServer.base);
      const create = async (method: 'CARD' | 'PIX') => {
        const response = await api('/api/v1/charges', { key: aKey.key, idempotency: randomUUID(), body: { amount_cents: 1500, method } });
        assert.equal(response.status, 201);
        return response.json();
      };
      const post = (url: string, outcome: string, redirect: RequestRedirect = 'follow') => fetch(checkoutServer.base + new URL(url).pathname + '?lang=en', {
        method: 'POST', body: new URLSearchParams({ outcome }), redirect,
      });
      const resultPage = async (url: string, outcome: string) => {
        const response = await post(url, outcome, 'manual');
        assert.equal(response.status, 303);
        assert.equal(response.headers.get('location'), new URL(url).pathname + '?lang=en');
        const page = await fetch(new URL(response.headers.get('location')!, checkoutServer.base));
        assert.equal(page.status, 200);
        return page.text();
      };
      const read = async (id: string) => (await api('/api/v1/charges/' + id, { key: aKey.key })).json();
      for (const [action, challenge, status] of [
        ['pass_3ds', 'succeeded', 'approved'], ['fail_3ds', 'failed', 'declined'], ['abandon_3ds', 'abandoned', 'declined'],
      ]) {
        const card = await create('CARD');
        assert.equal((await post(card.checkout_url, 'pass_3ds')).status, 200);
        assert.equal((await read(card.id)).status, 'pending');
        assert.equal((await post(card.checkout_url + 'invalid', 'start_3ds')).status, 404);
        assert.match(await resultPage(card.checkout_url, 'start_3ds'), /Sandbox 3-D Secure challenge/);
        assert.equal((await api('/api/v1/charges/' + card.id, { key: bKey.key })).status, 404);
        await post(card.checkout_url, 'approved');
        assert.equal((await read(card.id)).checkout_challenge, 'pending');
        assert.equal((await read(card.id)).status, 'pending');
        const pages = await Promise.all([resultPage(card.checkout_url, action), resultPage(card.checkout_url, action)]);
        for (const page of pages) assert.match(page, status === 'approved' ? /Payment approved/ : /Payment declined/);
        await post(card.checkout_url, action === 'pass_3ds' ? 'fail_3ds' : 'pass_3ds');
        const settled = await read(card.id);
        assert.equal(settled.checkout_challenge, challenge);
        assert.equal(settled.status, status);
        const { rows: events } = await db.query(`SELECT type FROM charge_events
          WHERE merchant_id = $1 AND charge_id = $2 AND type LIKE 'checkout.challenge.%' ORDER BY id`, [a.id, card.id]);
        assert.deepEqual(events.map(({ type }) => type), ['checkout.challenge.pending', 'checkout.challenge.' + challenge]);
      }
      const pix = await create('PIX');
      await post(pix.checkout_url, 'start_3ds');
      assert.equal((await read(pix.id)).checkout_challenge, undefined);
      assert.match(await resultPage(pix.checkout_url, 'approved'), /Payment approved/);
    });
    assert.equal((await request(`/dashboard/v1/api-keys/${aKey.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 204);
    assert.equal((await request('/api/v1/charges', { key: aKey.key })).status, 401);
    assert.equal((await request('/dashboard/v1/logout', { cookie: a.cookie, method: 'POST' })).status, 204);
    assert.equal((await request('/dashboard/v1/me', { cookie: a.cookie })).status, 401);
  } finally {
    await instance.close();
  }
});
