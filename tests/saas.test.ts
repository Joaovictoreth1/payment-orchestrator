import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';
import { digest } from '../backend/auth.ts';
import { reconcileOne } from '../backend/charges.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { deliverOne, signDelivery } from '../backend/webhooks.ts';

test('an unavailable database fails readiness but not liveness', async (t) => {
  const db = openDatabase('postgresql://localhost/unused');
  await db.end();
  const baseUrl = 'http://127.0.0.1';
  const server = createSaasServer({
    db, baseUrl, encryptionKey: randomBytes(32), providers: { sandbox: sandbox(baseUrl) },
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
  const server = createSaasServer({
    db, baseUrl, encryptionKey: randomBytes(32), providers: { sandbox: sandbox(baseUrl) },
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
  const db = openDatabase(connection!);
  const replicaDb = openDatabase(connection!);
  t.after(() => Promise.all([db.end(), replicaDb.end()]));
  await migrate(db);
  await migrate(db);
  const encryptionKey = randomBytes(32);
  let providerAttempts = 0;
  const remote = {
    async create() { providerAttempts++; throw new Error('timeout'); },
    async reconcile() { return { status: 'approved' as const }; },
  };
  const origin = 'http://127.0.0.1';
  const launch = async (pool = db) => {
    const server = createSaasServer({
      db: pool, encryptionKey, providers: { sandbox: sandbox(origin), mercado_pago: remote }, baseUrl: origin,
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
    function request(path: string, options: { body?: object; cookie?: string; key?: string; idempotency?: string; method?: string } = {}, base = instance.base) {
      const { body, cookie, key, idempotency, method } = options;
      return fetch(base + path, {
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
    const health = await request('/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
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
    assert.equal((await request(`/dashboard/v1/api-keys/${aKey.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 204);
    assert.equal((await request('/api/v1/charges', { key: aKey.key })).status, 401);
    assert.equal((await request('/dashboard/v1/logout', { cookie: a.cookie, method: 'POST' })).status, 204);
    assert.equal((await request('/dashboard/v1/me', { cookie: a.cookie })).status, 401);
  } finally {
    await instance.close();
  }
});
