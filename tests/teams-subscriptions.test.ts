import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { digest, session, signup } from '../backend/auth.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { queueOverdueInvoice } from '../backend/invoices.ts';
import { matchPublicRoute, publicRoutes } from '../backend/openapi.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { billSubscriptionOne, resumeSubscriptionOne, retrySubscriptionOne } from '../backend/subscriptions.ts';
import { changeMember } from '../backend/teams.ts';

const connection = process.env.TEST_DATABASE_URL;
const origin = 'http://127.0.0.1';
const encryptionKey = randomBytes(32);
const options = { encryptionKey, providers: { sandbox: sandbox(origin, encryptionKey) }, baseUrl: origin };
const password = 'only a test password';

async function serve(db: ReturnType<typeof openDatabase>) {
  const server = createSaasServer({ ...options, db });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    url: `${origin}:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test('the served OpenAPI 3.1 document covers every registered public method and path', async () => {
  const db = openDatabase('postgresql://unused@127.0.0.1:1/unused');
  const app = await serve(db);
  try {
    const response = await fetch(app.url + '/api/v1/openapi.json');
    assert.equal(response.status, 200);
    const spec = await response.json();
    assert.equal(spec.openapi, '3.1.0');
    const documented = Object.entries(spec.paths).flatMap(([url, methods]) =>
      Object.keys(methods as object).map((method) => `${method.toUpperCase()} ${url}`));
    assert.deepEqual(documented.filter((route) => route.includes(' /api/v1/')).sort(),
      publicRoutes.map((route) => `${route.method} /api/v1/${route.resource}`).sort());
    assert.deepEqual(documented.filter((route) => route.includes(' /dashboard/v1/')).sort(), [
      'DELETE /dashboard/v1/csv-schedules/{id}',
      'DELETE /dashboard/v1/customers/{id}/portal/{linkId}',
      'DELETE /dashboard/v1/saved-views/{id}',
      'GET /dashboard/v1/api-keys',
      'GET /dashboard/v1/api-keys/{id}/usage',
      'GET /dashboard/v1/api-request-logs',
      'GET /dashboard/v1/billing-email-templates',
      'GET /dashboard/v1/csv-exports',
      'GET /dashboard/v1/csv-exports/{id}',
      'GET /dashboard/v1/csv-schedules',
      'GET /dashboard/v1/custom-roles',
      'GET /dashboard/v1/customers/{id}/data-export',
      'GET /dashboard/v1/customers/{id}/portal',
      'GET /dashboard/v1/notification-preferences',
      'GET /dashboard/v1/notifications',
      'GET /dashboard/v1/overview-kpis',
      'GET /dashboard/v1/refund-settings',
      'GET /dashboard/v1/report-settings',
      'GET /dashboard/v1/revenue-recognition',
      'GET /dashboard/v1/revenue-recognition.csv',
      'GET /dashboard/v1/sandbox-bank-accounts',
      'GET /dashboard/v1/sandbox-onboarding',
      'GET /dashboard/v1/sandbox-payout-schedule',
      'GET /dashboard/v1/saved-views',
      'GET /dashboard/v1/search',
      'GET /dashboard/v1/settlement-settings',
      'GET /dashboard/v1/team-activity',
      'PATCH /dashboard/v1/members/{id}',
      'POST /dashboard/v1/api-keys',
      'POST /dashboard/v1/charges/{id}/refunds/{refundId}/decision',
      'POST /dashboard/v1/csv-schedules',
      'POST /dashboard/v1/custom-roles',
      'POST /dashboard/v1/customers/{id}/portal',
      'POST /dashboard/v1/invoices/{id}/hosted',
      'POST /dashboard/v1/sandbox-bank-accounts',
      'POST /dashboard/v1/sandbox-onboarding',
      'POST /dashboard/v1/saved-views',
      'POST /dashboard/v1/webhook-endpoints/{id}/re-enable',
      'POST /dashboard/v1/webhook-endpoints/{id}/rotate-secret',
      'POST /dashboard/v1/webhook-endpoints/{id}/test',
      'PUT /dashboard/v1/api-keys/{id}/ip-allowlist',
      'PUT /dashboard/v1/billing-email-templates',
      'PUT /dashboard/v1/custom-roles/{id}',
      'PUT /dashboard/v1/customers/{id}/anonymize',
      'PUT /dashboard/v1/notification-preferences',
      'PUT /dashboard/v1/notifications/{id}/read',
      'PUT /dashboard/v1/refund-settings',
      'PUT /dashboard/v1/report-settings',
      'PUT /dashboard/v1/sandbox-onboarding',
      'PUT /dashboard/v1/sandbox-payout-schedule',
      'PUT /dashboard/v1/settlement-settings',
      'PUT /dashboard/v1/webhook-endpoints/{id}/failure-limit',
      'PUT /dashboard/v1/webhook-endpoints/{id}/filters',
    ]);
    for (const [path, operations] of Object.entries(spec.paths)) {
      if (path.startsWith('/dashboard/v1/')) {
        for (const operation of Object.values(operations as Record<string, { security: unknown }>)) {
          assert.deepEqual(operation.security, [{ dashboardSession: [] }]);
        }
      }
    }
    for (const route of publicRoutes) assert.equal(matchPublicRoute(route.method, route.resource.replace('{id}', randomUUID())), route);
    for (const path of ['/api/v1/charges', '/api/v1/payment-links']) {
      const schema = spec.paths[path].post.requestBody.content['application/json'].schema;
      assert.deepEqual(schema.if, {
        required: ['provider', 'method'],
        properties: { provider: { const: 'mercado_pago' }, method: { const: 'PIX' } },
      }, path);
      assert.deepEqual(schema.then.required, ['payer_email'], path);
      assert.deepEqual(schema.else.not.required, ['payer_email'], path);
    }
    assert.equal((await fetch(app.url + '/api/v1/members')).status, 404);
    assert.equal((await fetch(app.url + '/api/v1/subscriptions')).status, 401);
  } finally {
    await app.close();
    await db.end();
  }
});

for (const [resource, body, table] of [
  ['api-keys', { name: 'Integration' }, 'api_keys'],
  ['webhook-endpoints', { url: 'https://example.com/events' }, 'webhook_endpoints'],
] as const) test(`${resource} creation requires membership at the time of the write`, { skip: !connection, timeout: 10_000 }, async (t) => {
  const db = openDatabase(connection!);
  await migrate(db);
  const app = await serve(db);
  try {
    const owner = (await signup(db, `${randomUUID()}@example.com`, password))!;
    const admin = (await signup(db, `${randomUUID()}@example.com`, password))!;
    await db.query("INSERT INTO merchant_members VALUES ($1, $2, 'admin')", [owner, admin]);
    const credential = await session(db, admin, owner);
    const query = db.query.bind(db);
    t.mock.method(db, 'query', (async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values);
      if (sql.includes('LEFT JOIN merchant_members') && values?.[0] === digest(credential)) {
        await changeMember(db, owner, { kind: 'user', id: owner, ip: null }, admin, null);
      }
      return result;
    }) as typeof db.query);
    const response = await fetch(app.url + '/dashboard/v1/' + resource, {
      method: 'POST', headers: { Cookie: `payment_session=${credential}`, 'Content-Type': 'application/json', 'X-Merchant-Id': owner },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 403);
    assert.equal((await db.query(`SELECT 1 FROM ${table} WHERE merchant_id = $1`, [owner])).rowCount, 0);
  } finally {
    await app.close();
    await db.end();
  }
});

test('teams enforce roles, one-use invites, tenant switching and append-only audit; subscription periods bill once', { skip: !connection }, async (t) => {
  const db = openDatabase(connection!);
  await migrate(db);
  const app = await serve(db);
  const merchants = new Map<string, string>();
  const req = (resource: string, { cookie, data, method = data ? 'POST' : 'GET', key, idempotency,
    merchant = cookie ? merchants.get(cookie) : undefined }: {
    cookie?: string; data?: object; method?: string; key?: string; idempotency?: string; merchant?: string | null;
  } = {}) => fetch(app.url + (key ? '/api/v1/' : '/dashboard/v1/') + resource, {
    method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(merchant ? { 'X-Merchant-Id': merchant } : {}),
      ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) }, body: data ? JSON.stringify(data) : undefined,
  });
  const cookieOf = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
  async function signup() {
    const email = `${randomUUID()}@example.com`;
    const response = await req('signup', { data: { email, password } });
    assert.equal(response.status, 201);
    const cookie = cookieOf(response);
    const { id } = await response.json();
    merchants.set(cookie, id);
    return { email, cookie, id };
  }
  async function invite(cookie: string, email: string, role: string) {
    const response = await req('invites', { cookie, data: { email, role } });
    assert.equal(response.status, 201);
    const { url, id } = await response.json();
    const token = new URL(url).hash.slice('#invite='.length);
    const { rows: [record] } = await db.query('SELECT token_hash FROM merchant_invites WHERE id = $1', [id]);
    assert.equal(record.token_hash, digest(token));
    return { token, id };
  }
  async function item(resource: string, cookie: string, data: object) {
    const response = await req(resource, { cookie, data });
    assert.equal(response.status, 201);
    return response.json();
  }
  try {
    const a = await signup();
    const b = await signup();
    const inviteViewer = await invite(a.cookie, b.email, 'viewer');
    const accept = (token: string, cookie?: string, provided?: string) => req('accept-invite', {
      cookie, data: { token, ...(provided ? { password: provided } : {}) },
    });
    const unused = await invite(a.cookie, `${randomUUID()}@example.com`, 'viewer');
    const wrongExisting = await accept(inviteViewer.token, undefined, 'short');
    const invalidNew = await accept(unused.token, undefined, 'short');
    assert.equal(wrongExisting.status, 401);
    assert.equal(invalidNew.status, 401);
    assert.deepEqual(await wrongExisting.json(), await invalidNew.json());
    assert.equal((await accept(inviteViewer.token, a.cookie)).status, 401);
    const joined = await accept(inviteViewer.token, b.cookie);
    assert.equal(joined.status, 200);
    const guest = cookieOf(joined);
    merchants.set(guest, a.id);
    assert.equal((await accept(inviteViewer.token, b.cookie)).status, 404);
    const me = await (await req('me', { cookie: guest })).json();
    assert.equal(me.id, a.id);
    assert.equal(me.role, 'viewer');
    assert.deepEqual(new Set(me.merchants.map(({ id }: { id: string }) => id)), new Set([a.id, b.id]));
    assert.equal((await req('charges', { cookie: guest })).status, 200);
    for (const resource of ['charges', 'customers', 'api-keys', 'webhook-endpoints', 'plans', 'subscriptions',
      `charges/${randomUUID()}/refunds`, `webhook-deliveries/${randomUUID()}/resend`]) {
      assert.equal((await req(resource, { cookie: guest, data: {} })).status, 403, resource);
    }
    assert.equal((await req('audit-log', { cookie: guest })).status, 403);
    assert.equal((await req('members', { cookie: guest })).status, 403);
    await t.test('saved views are private to a merchant membership, including viewers', async () => {
      const data = { screen: 'charges', name: 'Pending Pix', filters: { status: 'pending', method: 'PIX' } };
      const save = (input: object) => req('saved-views', { cookie: guest, data: input });
      const list = async (cookie: string) => (await (await req('saved-views', { cookie })).json()).items;
      const deleteAs = (cookie: string, id: string) => req('saved-views/' + id, { cookie, method: 'DELETE' });
      assert.equal((await save({ ...data, screen: 'customers' })).status, 400);
      assert.equal((await save({ ...data, filters: { from: '2025-02-29' } })).status, 400);
      const responses = await Promise.all([save(data), save(data)]);
      assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
      const [first, retry] = await Promise.all(responses.map((response) => response.json()));
      assert.deepEqual(first, retry);
      assert.deepEqual(await list(guest), [first]);
      assert.equal((await save({ ...data, filters: { status: 'approved' } })).status, 409);
      assert.deepEqual(await list(a.cookie), []);
      assert.deepEqual(await list(b.cookie), []);
      assert.equal((await deleteAs(a.cookie, first.id)).status, 204);
      assert.equal((await deleteAs(b.cookie, first.id)).status, 204);
      assert.deepEqual(await list(guest), [first]);
      const key = await item('api-keys', a.cookie, { name: 'Saved views read', scopes: ['read'] });
      assert.equal((await req('saved-views', { key: key.key })).status, 404);
      assert.equal((await deleteAs(guest, first.id)).status, 204);
      assert.equal((await deleteAs(guest, first.id)).status, 204);
      assert.deepEqual(await list(guest), []);
      const { rows } = await db.query(`SELECT action FROM audit_log WHERE merchant_id = $1 AND target_id = $2 ORDER BY id`, [a.id, first.id]);
      assert.deepEqual(rows.map(({ action }) => action), ['dashboard.view_saved', 'dashboard.view_removed']);
    });
    await t.test('custom roles delegate only selected capabilities in one merchant', async () => {
      const roleInput = { name: 'Customer support', permissions: ['customers:create', 'catalog:edit'] };
      assert.equal((await req('custom-roles', { cookie: guest, data: roleInput })).status, 403);
      assert.equal((await req('custom-roles', { cookie: guest })).status, 403);
      const local = await item('custom-roles', a.cookie, roleInput);
      const foreign = randomUUID();
      await db.query('INSERT INTO custom_team_roles (merchant_id, id, name, permissions) VALUES ($1,$2,$3,$4)',
        [b.id, foreign, roleInput.name, ['plans:create']]);
      const update = (custom_role_id?: string, role = 'viewer') => req(`members/${b.id}`, {
        method: 'PATCH', cookie: a.cookie, data: { role, custom_role_id },
      });
      assert.equal((await update(foreign)).status, 404);
      assert.equal((await update(local.id, 'admin')).status, 400);
      assert.equal((await update(local.id)).status, 204);
      const self = await (await req('me', { cookie: guest })).json();
      assert.equal(self.custom_role_id, local.id);
      assert.deepEqual(self.permissions, roleInput.permissions);
      const newCustomer = () => req('customers', { cookie: guest, data: { name: 'New customer', email: `${randomUUID()}@example.test` } });
      const catalog = () => req('catalog-products', { cookie: guest, idempotency: randomUUID(), data: { name: 'Managed product' } });
      assert.equal((await newCustomer()).status, 201);
      assert.equal((await catalog()).status, 201);
      assert.equal((await req('plans', { cookie: guest, data: { name: 'Blocked' } })).status, 403);
      assert.equal((await req('customers/' + randomUUID() + '/portal', { cookie: guest, method: 'POST' })).status, 403);
      assert.equal((await req('charges', { cookie: guest, data: {} })).status, 403);
      assert.equal((await req(`custom-roles/${local.id}`, { cookie: a.cookie, method: 'PUT',
        data: { ...roleInput, permissions: ['plans:create'] } })).status, 200);
      assert.equal((await newCustomer()).status, 403);
      assert.equal((await catalog()).status, 403);
      assert.equal((await req('plans', { cookie: guest, data: { name: 'Delegated', amount_cents: 100, interval: 'month' } })).status, 201);
      assert.equal((await update()).status, 204);
      const history = await db.query(`SELECT action FROM audit_log WHERE merchant_id = $1 AND target_id = $2 ORDER BY id`, [a.id, local.id]);
      assert.deepEqual(history.rows.map((row) => row.action), ['team.role_created', 'team.role_updated']);
    });
    assert.equal((await req('switch-merchant', { cookie: guest, data: { merchant_id: randomUUID() } })).status, 404);
    assert.equal((await req('switch-merchant', { cookie: guest, data: { merchant_id: b.id } })).status, 204);
    assert.equal((await (await req('me', { cookie: guest })).json()).role, 'owner');
    const stale = await req('api-keys', { cookie: guest, data: { name: 'Wrong tab' } });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'merchant_context_changed');
    assert.equal((await req('api-keys', { cookie: guest, merchant: null, data: { name: 'Missing context' } })).status, 409);
    assert.deepEqual(await (await req('api-keys', { cookie: guest })).json(), []);
    assert.equal((await req(`members/${a.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 409);
    assert.equal((await req('switch-merchant', { cookie: guest, data: { merchant_id: a.id } })).status, 204);
    const outstanding = await invite(a.cookie, b.email, 'viewer');
    assert.equal((await req(`members/${b.id}`, { cookie: a.cookie, method: 'DELETE' })).status, 204);
    assert.equal((await accept(outstanding.token, b.cookie)).status, 404);
    assert.equal((await req('charges', { cookie: guest })).status, 403);
    assert.equal((await req('switch-merchant', { cookie: guest, data: { merchant_id: a.id } })).status, 404);
    assert.equal((await req('switch-merchant', { cookie: guest, data: { merchant_id: b.id } })).status, 204);
    const renewed = await invite(a.cookie, b.email, 'viewer');
    const rejoined = await accept(renewed.token, b.cookie);
    assert.equal(rejoined.status, 200);
    const currentViewer = cookieOf(rejoined);
    merchants.set(currentViewer, a.id);

    const expired = await invite(a.cookie, `${randomUUID()}@example.com`, 'viewer');
    await db.query("UPDATE merchant_invites SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired.id]);
    assert.equal((await accept(expired.token, undefined, password)).status, 404);
    const adminEmail = `${randomUUID()}@example.com`;
    const inviteAdmin = await invite(a.cookie, adminEmail, 'admin');
    const raced = await Promise.all([accept(inviteAdmin.token, undefined, password), accept(inviteAdmin.token, undefined, password)]);
    assert.deepEqual(raced.map(({ status }) => status).sort(), [200, 404]);
    const admin = cookieOf(raced.find(({ status }) => status === 200)!);
    merchants.set(admin, a.id);
    const adminAccount = await (await req('me', { cookie: admin })).json();
    assert.equal(adminAccount.email, adminEmail);
    assert.equal(adminAccount.role, 'admin');
    const createOwnMerchant = (password: string) => req('signup', { data: { email: adminEmail, password } });
    assert.equal((await createOwnMerchant('an incorrect password')).status, 409);
    const attempts = await Promise.all([createOwnMerchant(password), createOwnMerchant(password)]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
    const newOwner = cookieOf(attempts.find(({ status }) => status === 201)!);
    const newAccount = await (await req('me', { cookie: newOwner })).json();
    assert.equal(newAccount.user_id, adminAccount.user_id);
    assert.equal(newAccount.id, adminAccount.user_id);
    assert.equal(newAccount.role, 'owner');
    assert.equal(newAccount.merchants.find(({ id }: { id: string }) => id === a.id).role, 'admin');
    assert.equal((await req('invites', { cookie: admin, data: { email: b.email, role: 'owner' } })).status, 403);
    assert.equal((await req(`members/${b.id}`, { cookie: admin, method: 'PATCH', data: { role: 'owner' } })).status, 403);
    const key = await item('api-keys', admin, { name: 'API de teste' });
    assert.equal((await req('members', { key: key.key })).status, 404);
    const endpoint = await item('webhook-endpoints', admin, { url: 'https://example.com/events' });
    const filtered = await (await req(`audit-log?action=key.created&actor_id=${adminAccount.user_id}`, { cookie: admin })).json();
    assert.deepEqual(filtered.items.map((row: { actor_id: string; target_id: string; ip: string }) => [row.actor_id, row.target_id, row.ip]),
      [[adminAccount.user_id, key.id, '127.0.0.1']]);
    assert.deepEqual((await (await req('audit-log', { cookie: b.cookie })).json()).items, []);
    await assert.rejects(db.query('UPDATE audit_log SET action = $1 WHERE merchant_id = $2', ['modified', a.id]), /append-only/);

    const customer = await item('customers', admin, { name: 'Ana', email: 'ana@example.com' });
    const foreignCustomer = await item('customers', b.cookie, { name: 'Bia', email: 'bia@example.com' });
    await t.test('overview compares complete UTC ranges and scopes totals to the active merchant', async () => {
      const sample = async (cookie: string, date: string, amount_cents: number, outcome: string) => {
        const response = await req('charges', { cookie, idempotency: randomUUID(), data: { amount_cents, method: 'CARD' } });
        assert.equal(response.status, 201);
        const payment = await response.json();
        assert.equal((await fetch(app.url + new URL(payment.checkout_url).pathname, {
          method: 'POST', body: new URLSearchParams({ outcome }),
        })).status, 200);
        await db.query('UPDATE charges SET created_at = $2 WHERE id = $1', [payment.id, date]);
      };
      await sample(a.cookie, '2024-02-29T00:00:00Z', 321, 'approved');
      await sample(a.cookie, '2024-03-01T23:59:59.999Z', 111, 'declined');
      await sample(a.cookie, '2024-02-28T23:59:59.999Z', 200, 'approved');
      await sample(a.cookie, '2024-03-02T00:00:00Z', 500, 'approved');
      await sample(b.cookie, '2024-03-01T12:00:00Z', 900, 'approved');
      const results = 'overview-kpis?from=2024-02-29&to=2024-03-01';
      assert.equal((await req(results, {})).status, 401);
      assert.equal((await req(results, { key: key.key })).status, 404);
      const mine = await (await req(results, { cookie: currentViewer })).json();
      assert.deepEqual(mine, {
        current: { from: '2024-02-29', to: '2024-03-01', approved: 1, declined: 1, open: 0, expired: 0, volume_cents: '321' },
        previous: { from: '2024-02-27', to: '2024-02-28', approved: 1, declined: 0, open: 0, expired: 0, volume_cents: '200' },
      });
      const theirs = await (await req(results, { cookie: b.cookie })).json();
      assert.equal(theirs.current.volume_cents, '900');
      assert.equal(theirs.previous.volume_cents, '0');
      for (const query of ['from=2024-02-29', 'from=2023-02-29&to=2023-03-01', 'from=2024-03-01&to=2024-02-29',
        'from=2024-02-29&to=2025-03-02', 'from=2024-02-29&from=2024-02-29&to=2024-03-01']) {
        assert.equal((await req('overview-kpis?' + query, { cookie: a.cookie })).status, 400);
      }
    });
    await t.test('partial refunds reserve balance until a distinct operator decides', async () => {
      const configure = (cookie: string, threshold_cents: number | null) => req('refund-settings', {
        method: 'PUT', cookie, data: { threshold_cents },
      });
      assert.equal((await configure(admin, 500)).status, 403);
      assert.equal((await configure(a.cookie, 500)).status, 200);
      try {
        const response = await req('charges', { cookie: a.cookie, idempotency: randomUUID(),
          data: { amount_cents: 1800, method: 'CARD' } });
        assert.equal(response.status, 201);
        const payment = await response.json();
        assert.equal((await fetch(app.url + new URL(payment.checkout_url).pathname, {
          method: 'POST', body: new URLSearchParams({ outcome: 'approved' }),
        })).status, 200);
        const submit = (amount_cents: number, reason = 'duplicate', idempotency = randomUUID()) =>
          req(`charges/${payment.id}/refunds`, { cookie: a.cookie, idempotency, data: { amount_cents, reason } });
        assert.equal((await submit(500, 'invalid')).status, 400);
        const small = await submit(500);
        assert.equal(small.status, 201);
        assert.equal((await small.json()).status, 'approved');
        const key = randomUUID();
        const waiting = await submit(800, 'duplicate', key);
        assert.equal(waiting.status, 202);
        const refund = await waiting.json();
        assert.equal(refund.reason, 'duplicate');
        assert.equal(refund.status, 'awaiting_approval');
        assert.deepEqual(await (await submit(800, 'duplicate', key)).json(), refund);
        assert.equal((await submit(800, 'other', key)).status, 409);
        assert.equal((await submit(501)).status, 409);
        const path = `charges/${payment.id}/refunds/${refund.id}/decision`;
        const decide = (cookie: string, decision: 'approve' | 'reject', resource = path) => req(resource, { cookie, data: { decision } });
        assert.equal((await decide(currentViewer, 'approve')).status, 403);
        assert.equal((await decide(a.cookie, 'approve')).status, 403);
        assert.equal((await decide(b.cookie, 'approve')).status, 404);
        assert.equal((await decide(admin, 'reject')).status, 200);
        assert.equal((await decide(admin, 'reject')).status, 200);
        assert.equal((await decide(admin, 'approve')).status, 409);
        const replacement = await (await submit(800, 'other')).json();
        assert.equal(replacement.status, 'awaiting_approval');
        const approvalPath = `charges/${payment.id}/refunds/${replacement.id}/decision`;
        const approved = await decide(admin, 'approve', approvalPath);
        assert.equal(approved.status, 200);
        assert.equal((await approved.json()).status, 'approved');
        assert.equal((await decide(admin, 'approve', approvalPath)).status, 200);
        const detail = await (await req('charges/' + payment.id, { cookie: a.cookie })).json();
        assert.equal(detail.refunded_cents, 1300);
        assert.equal(detail.pending_refund_cents, 0);
        assert.deepEqual(detail.refund_approvals, []);
        const actions = await db.query('SELECT action FROM audit_log WHERE target_id = $1 ORDER BY id', [replacement.id]);
        assert.deepEqual(actions.rows.map(({ action }) => action), ['refund.requested', 'refund.approval_granted']);
      } finally {
        assert.equal((await configure(a.cookie, null)).status, 200);
      }
    });
    await t.test('bulk tagging and refunds enforce scope, tenant boundaries and replay safety', async () => {
      const make = async (cookie: string, approved: boolean) => {
        const response = await req('charges', { cookie, idempotency: randomUUID(), data: { amount_cents: 700, method: 'PIX' } });
        assert.equal(response.status, 201);
        const charge = await response.json();
        if (approved) assert.equal((await fetch(app.url + new URL(charge.checkout_url).pathname, {
          method: 'POST', body: new URLSearchParams({ outcome: 'approved' }),
        })).status, 200);
        return charge.id;
      };
      const one = await make(admin, true);
      const two = await make(admin, false);
      const foreign = await make(b.cookie, true);
      const allowTags = await item('api-keys', admin, { name: 'Tags only', scopes: ['charges:write'] });
      const allowRefunds = await item('api-keys', admin, { name: 'Refunds only', scopes: ['refunds:write'] });
      const tagging = (cookie: string, charge_ids: string[], tag = ' Needs-Review ') =>
        req('charge-batch-tags', { cookie, data: { charge_ids, tag } });
      const key = randomUUID();
      const refunding = (charge_ids: string[], confirm = true, idempotency = key) =>
        req('charge-batch-refunds', { key: allowRefunds.key, idempotency, data: { charge_ids, confirm } });
      const tagsOf = async (id: string, cookie = admin) => (await (await req(`charges/${id}`, { cookie })).json()).tags;
      assert.equal((await tagging(currentViewer, [one])).status, 403);
      assert.equal((await tagging(admin, [one, foreign])).status, 404);
      assert.equal((await tagging(admin, [one, one])).status, 400);
      assert.equal((await tagging(admin, [one], '<script>')).status, 400);
      assert.deepEqual(await tagsOf(one), []);
      assert.equal((await req('charge-batch-tags', { key: allowRefunds.key, data: { charge_ids: [one], tag: 'other' } })).status, 403);
      assert.equal((await req('charge-batch-tags', { key: allowTags.key, data: { charge_ids: [one, two], tag: ' Needs-Review ' } })).status, 200);
      assert.equal((await tagging(admin, [one, two])).status, 200);
      assert.deepEqual(await tagsOf(one), ['needs-review']);
      assert.deepEqual(await tagsOf(two), ['needs-review']);
      assert.deepEqual(await tagsOf(foreign, b.cookie), []);
      assert.equal((await req('charge-batch-refunds', { key: allowTags.key, idempotency: key, data: { charge_ids: [one], confirm: true } })).status, 403);
      assert.equal((await req('charge-batch-refunds', { cookie: currentViewer, idempotency: key, data: { charge_ids: [one], confirm: true } })).status, 403);
      assert.equal((await refunding([one, foreign])).status, 404);
      assert.equal((await refunding([one, two], false)).status, 400);
      assert.equal((await req('refund-settings', { cookie: a.cookie, method: 'PUT', data: { threshold_cents: 500 } })).status, 200);
      try {
        const response = await refunding([one, two]);
        assert.equal(response.status, 200);
        const result = await response.json();
        const outcome = new Map(result.items.map((entry: { charge_id: string; refund?: { status: string }; error?: string }) =>
          [entry.charge_id, entry.refund?.status ?? entry.error]));
        assert.equal(outcome.get(one), 'awaiting_approval');
        assert.equal(outcome.get(two), 'balance');
        assert.deepEqual(await (await refunding([two, one])).json(), result);
        assert.equal((await refunding([one])).status, 409);
        const requested = await db.query('SELECT id FROM refunds WHERE merchant_id = $1 AND charge_id = $2', [a.id, one]);
        assert.equal(requested.rowCount, 1);
      } finally {
        assert.equal((await req('refund-settings', { cookie: a.cookie, method: 'PUT', data: { threshold_cents: null } })).status, 200);
      }
    });
    await t.test('owner exports and anonymizes customer data without erasing financial records', async () => {
      const person = await item('customers', admin, { name: 'Privacy example', email: 'privacy@example.test', document: 'fake-doc',
        tax_id: '529.982.247-25' });
      assert.equal(person.tax_id, '52998224725');
      const base = `customers/${person.id}`;
      const setTax = (cookie: string, tax_id: string | null) => req(base + '/tax-id', { method: 'PUT', cookie, data: { tax_id } });
      assert.equal((await setTax(currentViewer, '04.252.011/0001-10')).status, 403);
      assert.equal((await setTax(b.cookie, '04.252.011/0001-10')).status, 404);
      for (const invalid of ['529.982.247-26', '00000000000', '04.252.011/0001-00', '12.ABC.345/01DE-34', '04.252.011.0001-10']) {
        assert.equal((await setTax(admin, invalid)).status, 400);
      }
      const taxReadKey = await item('api-keys', admin, { name: 'Tax ID read only', scopes: ['read'] });
      assert.equal((await req(base + '/tax-id', { method: 'PUT', key: taxReadKey.key, data: { tax_id: null } })).status, 403);
      assert.equal((await setTax(admin, null)).status, 200);
      assert.equal((await (await setTax(admin, '12.ABC.345/01DE-35')).json()).tax_id, '12ABC34501DE35');
      assert.equal((await (await setTax(admin, '04.252.011/0001-10')).json()).tax_id, '04252011000110');
      assert.equal((await setTax(admin, '04252011000110')).status, 200);
      const exportPath = `${base}/data-export`;
      const erasePath = `${base}/anonymize`;
      const pay = await req('charges', { cookie: admin, idempotency: randomUUID(),
        data: { amount_cents: 1300, customer_id: person.id, provider: 'sandbox', method: 'PIX' } });
      assert.equal(pay.status, 201);
      const payment = await pay.json();
      const annotations = { tags: [' Privacy-Test '], metadata: { source: 'demo', note: 'Ação' } };
      const change = (id: string, cookie: string, data: object, resource = 'customers') =>
        req(`${resource}/${id}/metadata`, { method: 'PUT', cookie, data });
      assert.equal((await change(person.id, currentViewer, annotations)).status, 403);
      assert.equal((await change(person.id, b.cookie, annotations)).status, 404);
      assert.equal((await change(payment.id, b.cookie, annotations, 'charges')).status, 404);
      for (const invalid of [{ ...annotations, tags: ['tag', 'TAG'] }, { ...annotations, metadata: { zero: 0 } },
        { ...annotations, metadata: { bad: '\u0000' } }, { ...annotations, metadata: { long: 'x'.repeat(257) } }]) {
        assert.equal((await change(person.id, admin, invalid)).status, 400);
      }
      const savedMetadata = await change(person.id, admin, annotations);
      assert.equal(savedMetadata.status, 200);
      assert.deepEqual(await savedMetadata.json(), { id: person.id, tags: ['privacy-test'], metadata: annotations.metadata });
      assert.equal((await change(person.id, admin, annotations)).status, 200);
      const lookup = async (resource: string, cookie: string) => (await (await req(resource, { cookie })).json()).items;
      const tag = (resource: string) => resource + '?tag=privacy-test';
      const searchPath = 'search?q=tag%3APRIVACY-TEST';
      assert.equal((await change(payment.id, admin, annotations, 'charges')).status, 200);
      assert.deepEqual((await lookup(tag('charges'), currentViewer)).map(({ id }: { id: string }) => id), [payment.id]);
      assert.deepEqual((await lookup(tag('customers'), currentViewer)).map(({ id }: { id: string }) => id), [person.id]);
      assert.deepEqual((await lookup(searchPath, currentViewer)).map(({ id }: { id: string }) => id), [payment.id, person.id]);
      for (const path of [tag('charges'), tag('customers'), searchPath]) assert.deepEqual(await lookup(path, b.cookie), []);
      const saved = { fixture: 'visa', customer_id: person.id };
      const save = () => req('saved-cards', { cookie: admin, data: saved, idempotency: randomUUID() });
      const savedResponse = await save();
      assert.equal(savedResponse.status, 201);
      const card = await savedResponse.json();
      const grant = () => req(`${base}/portal`, { cookie: admin, method: 'POST' });
      const issued = await grant();
      assert.equal(issued.status, 201);
      const link = await issued.json();
      const portalUrl = app.url + new URL(link.url).pathname;
      const portal = () => fetch(portalUrl);
      assert.equal((await portal()).status, 200);
      const submit = (data: Record<string, string>, origin = serverOrigin) => fetch(portalUrl, {
        method: 'POST', redirect: 'manual', headers: { Origin: origin }, body: new URLSearchParams(data),
      });
      const billing = { billing_name: '<Sandbox buyer>', billing_address: 'Sandbox Way 10' };
      const serverOrigin = new URL(link.url).origin;
      assert.equal((await submit(billing, 'https://other.example.test')).status, 403);
      assert.equal((await submit({ ...billing, billing_address: ' ' })).status, 400);
      assert.equal((await submit(billing)).status, 303);
      assert.equal((await submit(billing)).status, 303);
      assert.match(await (await portal()).text(), /&lt;Sandbox buyer&gt;/);
      const replace = { card_id: card.id, fixture: 'mastercard' };
      const otherCardResponse = await req('saved-cards', { cookie: admin, data: { ...saved, customer_id: customer.id }, idempotency: randomUUID() });
      assert.equal(otherCardResponse.status, 201);
      const otherCard = await otherCardResponse.json();
      assert.equal((await submit({ ...replace, card_id: otherCard.id })).status, 404);
      assert.equal((await submit(replace)).status, 303);
      assert.equal((await submit(replace)).status, 303);
      assert.match(await (await portal()).text(), /Mastercard · 4444/);
      const invoice = (id: string) => fetch(portalUrl + '?invoice_pdf=' + id);
      assert.equal((await invoice(payment.id)).status, 404);
      const confirmPayment = (url: string) => fetch(app.url + new URL(url).pathname, {
        method: 'POST', body: new URLSearchParams({ outcome: 'approved' }),
      });
      assert.equal((await confirmPayment(payment.checkout_url)).status, 200);
      const pdf = await invoice(payment.id);
      assert.equal(pdf.headers.get('content-type'), 'application/pdf');
      const pdfText = await pdf.text();
      assert.match(pdfText, /^%PDF-1\.4/);
      assert.match(pdfText, /CNPJ: 04252011000110/);
      const alienPaymentResponse = await req('charges', { cookie: admin, idempotency: randomUUID(),
        data: { amount_cents: 1700, customer_id: customer.id, method: 'PIX' } });
      assert.equal(alienPaymentResponse.status, 201);
      const alienPayment = await alienPaymentResponse.json();
      assert.equal((await confirmPayment(alienPayment.checkout_url)).status, 200);
      assert.equal((await invoice(alienPayment.id)).status, 404);
      const quote = { customer_id: person.id, amount_cents: 1000, description: 'private memo' };
      const createQuote = () => req('quotes', { cookie: admin, data: quote, idempotency: randomUUID() });
      assert.equal((await createQuote()).status, 201);
      for (const cookie of [admin, currentViewer]) {
        assert.equal((await req(exportPath, { cookie })).status, 403);
        assert.equal((await req(erasePath, { cookie, method: 'PUT' })).status, 403);
      }
      assert.equal((await req(exportPath, { cookie: b.cookie })).status, 404);
      assert.equal((await req(erasePath, { cookie: b.cookie, method: 'PUT' })).status, 404);
      assert.equal((await req(exportPath, { key: key.key })).status, 404);
      assert.equal((await req(erasePath, { key: key.key, method: 'PUT' })).status, 404);
      assert.equal((await req(exportPath, { cookie: a.cookie, merchant: null })).status, 409);
      const response = await req(exportPath, { cookie: a.cookie });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.match(response.headers.get('content-disposition') ?? '', /^attachment/);
      const exported = await response.json();
      assert.equal(exported.customer.document, person.document);
      assert.equal(exported.customer.tax_id, '04252011000110');
      assert.deepEqual(exported.customer.tags, ['privacy-test']);
      assert.deepEqual(exported.payments[0].metadata, annotations.metadata);
      assert.equal(exported.payments[0].id, payment.id);
      assert.equal(exported.quotes[0].description, 'private memo');
      assert.equal(exported.saved_cards.length, 2);
      assert.deepEqual(exported.billing_details, billing);
      const erase = () => req(erasePath, { cookie: a.cookie, method: 'PUT' });
      const erasures = await Promise.all([erase(), erase()]);
      assert.deepEqual(erasures.map((entry) => entry.status), [200, 200]);
      const [first, second] = await Promise.all(erasures.map((entry) => entry.json()));
      assert.deepEqual(first, second);
      assert.equal((await portal()).status, 404);
      assert.equal((await invoice(payment.id)).status, 404);
      assert.equal((await submit(billing)).status, 404);
      assert.equal((await save()).status, 404);
      assert.equal((await grant()).status, 404);
      assert.equal((await createQuote()).status, 404);
      const stored = await (await req(base, { cookie: admin })).json();
      assert.equal(stored.name, 'Anonymized customer');
      assert.equal(stored.email, `${person.id}@anonymized.invalid`);
      assert.equal(stored.document, null);
      assert.equal(stored.tax_id, null);
      assert.deepEqual(stored.metadata, {});
      assert.deepEqual(stored.tags, []);
      assert.deepEqual(stored.charges.items[0].metadata, {});
      assert.deepEqual(await lookup(searchPath, currentViewer), []);
      assert.equal((await change(person.id, admin, annotations)).status, 404);
      const invoiceAfterErasure = await req(`invoices/${payment.id}`, { cookie: admin });
      assert.equal(invoiceAfterErasure.status, 200);
      assert.doesNotMatch(await invoiceAfterErasure.text(), /04252011000110/);
      assert.equal(stored.anonymized_at, first.anonymized_at);
      assert.equal(stored.charges.items[0].id, payment.id);
      const history = await db.query(`SELECT action FROM audit_log WHERE merchant_id = $1 AND target_id = $2 ORDER BY id`, [a.id, person.id]);
      assert.deepEqual(history.rows.map((row) => row.action),
        ['customer.tax_id_updated', 'customer.tax_id_updated', 'customer.tax_id_updated', 'customer.tax_id_updated',
          'customer.metadata_updated', 'customer.portal_created', 'customer.billing_details_updated', 'customer.data_exported', 'customer.anonymized']);
      const erased = await (await req(exportPath, { cookie: a.cookie })).json();
      assert.equal(erased.quotes[0].description, '');
      assert.ok(erased.saved_cards[0].revoked_at);
      assert.equal(erased.billing_details, undefined);
      assert.ok(!JSON.stringify(erased).includes(person.email));
      assert.equal((await (await req(`customers/${foreignCustomer.id}`, { cookie: b.cookie })).json()).email, foreignCustomer.email);
    });
    const planData = { name: 'Plano mensal', amount_cents: 2500, interval: 'month' };
    const plan = await item('plans', admin, planData);
    assert.equal((await req(`plans/${plan.id}`, { cookie: b.cookie })).status, 404);
    assert.equal((await req('subscriptions', { key: key.key, data: { plan_id: plan.id, customer_id: foreignCustomer.id } })).status, 404);
    const trial = await item('plans', admin, { ...planData, interval: 'year', trial_days: 14 });
    const trialSub = await item('subscriptions', admin, { plan_id: trial.id, customer_id: customer.id });
    assert.equal(Date.parse(trialSub.next_bill_at) - Date.parse(trialSub.created_at), 14 * 86_400_000);
    const started = await req('subscriptions', { key: key.key, data: { plan_id: plan.id, customer_id: customer.id } });
    assert.equal(started.status, 201);
    const subscription = await started.json();
    assert.equal((await req(`subscriptions/${subscription.id}/cancel`, { cookie: b.cookie, method: 'POST' })).status, 404);
    const runBill = () => billSubscriptionOne(db, origin, encryptionKey);
    assert.deepEqual((await Promise.all([runBill(), runBill()])).sort(), [false, true]);
    const getSub = async () => (await req(`subscriptions/${subscription.id}`, { key: key.key })).json();
    const initialPeriod = await getSub();
    assert.ok(initialPeriod.current_charge_id);
    const restarted = openDatabase(connection!);
    try {
      assert.equal(await billSubscriptionOne(restarted, origin, encryptionKey), false);
    } finally {
      await restarted.end();
    }
    const billedCharge = await (await req(`charges/${initialPeriod.current_charge_id}`, { key: key.key })).json();
    assert.equal(billedCharge.amount_cents, 2500);
    assert.equal(new URL(billedCharge.checkout_url).pathname.split('.').at(0), `/checkout/${billedCharge.id}`);
    await t.test('dashboard viewers receive payment details, but not checkout credentials', async () => {
      const viewer = guest;
      assert.equal((await req('switch-merchant', { cookie: viewer, data: { merchant_id: a.id } })).status, 204);
      const read = async (resource: string, cookie = viewer) => {
        const response = await req(resource, { cookie });
        assert.equal(response.status, 200, resource);
        return response.json();
      };
      const details = await read(`charges/${billedCharge.id}`);
      assert.equal(details.id, billedCharge.id);
      assert.ok(details.checkout_url === null, 'Viewer received a checkout credential');
      assert.equal((await read('charges')).items.find((row: { id: string }) => row.id === billedCharge.id).checkout_url, null);
      assert.equal((await read(`customers/${customer.id}`)).charges.items[0].checkout_url, null);
      const createdLink = await req('payment-links', { cookie: admin, idempotency: randomUUID(),
        data: { provider: 'sandbox', method: 'PIX', amount_cents: 2500 } });
      assert.equal(createdLink.status, 201);
      const link = await createdLink.json();
      assert.equal((await read(`payment-links/${link.id}`)).checkout_url, null);
      assert.equal((await read('payment-links')).items[0].checkout_url, null);
      const deliveries = (cookie?: string) => read('webhook-deliveries?limit=100', cookie);
      const billed = async (cookie?: string) => (await deliveries(cookie)).items.find(
        (row: { event: { type: string } }) => row.event.type === 'subscription.billed').event.data.charge;
      assert.equal((await billed()).id, billedCharge.id);
      assert.equal((await billed()).checkout_url, undefined);
      assert.ok((await billed(admin)).checkout_url);
      const created = (await deliveries()).items.find((row: { event: { type: string; data: { id: string } } }) =>
        row.event.type === 'charge.created' && row.event.data.id === billedCharge.id).event.data;
      assert.equal(created.checkout_url, undefined);
    });
    const checkout = async (id: string, outcome: string) => {
      const { checkout_url } = await (await req(`charges/${id}`, { key: key.key })).json();
      return fetch(app.url + new URL(checkout_url).pathname, {
        method: 'POST', body: new URLSearchParams({ outcome }),
      });
    };
    assert.equal((await checkout(initialPeriod.current_charge_id, 'declined')).status, 200);
    assert.equal((await getSub()).status, 'past_due');
    await db.query('UPDATE subscriptions SET dunning_at = now() WHERE id = $1', [subscription.id]);
    assert.equal(await retrySubscriptionOne(db, origin, options.encryptionKey), true);
    const retry = await getSub();
    assert.notEqual(retry.current_charge_id, initialPeriod.current_charge_id);
    assert.equal((await checkout(retry.current_charge_id, 'approved')).status, 200);
    assert.equal((await getSub()).status, 'active');
    const makeDue = () => db.query(`UPDATE subscriptions SET next_bill_at = now(), billing_anchor = now() - interval '1 month' WHERE id = $1`, [subscription.id]);
    await makeDue();
    assert.equal(await runBill(), true);
    const nextPeriod = await getSub();
    assert.notEqual(nextPeriod.current_charge_id, initialPeriod.current_charge_id);
    assert.equal((await checkout(nextPeriod.current_charge_id, 'approved')).status, 200);
    assert.equal((await getSub()).status, 'active');
    assert.equal((await req(`subscriptions/${subscription.id}/cancel`, { key: key.key, method: 'POST' })).status, 200);
    await makeDue();
    assert.equal(await runBill(), true);
    assert.equal((await getSub()).status, 'canceled');
    const { rows: periods } = await db.query('SELECT period_number FROM subscription_periods WHERE subscription_id = $1 ORDER BY period_number', [subscription.id]);
    assert.deepEqual(periods, [{ period_number: 0 }, { period_number: 1 }]);
    const { rows: events } = await db.query(`SELECT payload::jsonb ->> 'type' AS type FROM webhook_deliveries
      WHERE endpoint_id = $1 AND payload::jsonb #>> '{data,id}' = $2`, [endpoint.id, subscription.id]);
    assert.deepEqual(events.map(({ type }) => type).sort(), [
      'subscription.active', 'subscription.billed', 'subscription.billed', 'subscription.cancel_scheduled',
      'subscription.canceled', 'subscription.created', 'subscription.past_due', 'subscription.retry',
    ]);

    const cancel = (id: string) => req(`subscriptions/${id}/cancel`, { key: key.key, method: 'POST' });
    const loadSubscription = async (id: string) => (await req(`subscriptions/${id}`, { key: key.key })).json();
    const dueNow = (id: string) => db.query('UPDATE subscriptions SET next_bill_at = now() WHERE id = $1', [id]);
    await t.test('canceling after a renewal starts preserves its charge when the worker is late', async () => {
      const delayed = await item('subscriptions', admin, { plan_id: plan.id, customer_id: customer.id });
      assert.equal(await runBill(), true);
      const initial = await loadSubscription(delayed.id);
      assert.ok(initial.current_charge_id);
      assert.equal((await checkout(initial.current_charge_id, 'approved')).status, 200);
      const { rows: [due] } = await db.query(`UPDATE subscriptions SET next_bill_at = now() - interval '1 minute',
        billing_anchor = now() - interval '1 month' - interval '1 minute'
        WHERE id = $1 RETURNING next_bill_at`, [delayed.id]);
      assert.equal((await cancel(delayed.id)).status, 200);
      assert.equal(await runBill(), true);
      const renewedPeriod = await loadSubscription(delayed.id);
      assert.equal(renewedPeriod.status, 'active');
      assert.notEqual(renewedPeriod.current_charge_id, initial.current_charge_id);
      const { rows: [period] } = await db.query('SELECT period_start, charge_id FROM subscription_periods WHERE subscription_id = $1 AND period_number = 1', [delayed.id]);
      assert.deepEqual(period, { period_start: due.next_bill_at, charge_id: renewedPeriod.current_charge_id });
      assert.equal((await checkout(renewedPeriod.current_charge_id, 'approved')).status, 200);
      await dueNow(delayed.id);
      assert.equal(await runBill(), true);
      const canceled = await loadSubscription(delayed.id);
      assert.equal(canceled.status, 'canceled');
      assert.equal(canceled.current_charge_id, renewedPeriod.current_charge_id);
    });
    const ending = await item('subscriptions', admin, { plan_id: plan.id, customer_id: customer.id });
    assert.equal((await cancel(ending.id)).status, 200);
    assert.equal(await runBill(), true);
    const firstBill = await loadSubscription(ending.id);
    assert.equal(firstBill.status, 'active');
    assert.ok(firstBill.current_charge_id);
    assert.equal(firstBill.cancel_at_period_end, true);
    await dueNow(ending.id);
    assert.equal(await runBill(), true);
    const ended = await loadSubscription(ending.id);
    assert.equal(ended.status, 'canceled');
    assert.equal(ended.current_charge_id, firstBill.current_charge_id);
    assert.equal((await cancel(trialSub.id)).status, 200);
    await dueNow(trialSub.id);
    assert.equal(await runBill(), true);
    const endedTrial = await loadSubscription(trialSub.id);
    assert.equal(endedTrial.status, 'canceled');
    assert.equal(endedTrial.current_charge_id, null);

    await t.test('plan changes prorate paid periods and preserve tenant and retry boundaries', async () => {
      const premium = await item('plans', admin, { ...planData, name: 'Premium', amount_cents: 7500 });
      const readOnly = await item('api-keys', admin, { name: 'Proration read', scopes: ['read'] });
      for (const [from, to, sign] of [[plan, premium, 1], [premium, plan, -1]] as const) {
        const sub = await item('subscriptions', admin, { plan_id: from.id, customer_id: customer.id });
        const path = `subscriptions/${sub.id}/plan-change`;
        const data = { plan_id: to.id };
        const preview = () => req(path + '-preview', { data, key: key.key });
        assert.equal((await preview()).status, 409);
        assert.equal(await runBill(), true);
        const billed = await loadSubscription(sub.id);
        assert.equal((await checkout(billed.current_charge_id, 'approved')).status, 200);
        await db.query(`UPDATE subscription_periods SET period_start = now() - interval '15 days' WHERE subscription_id = $1`, [sub.id]);
        await db.query(`UPDATE subscriptions SET next_bill_at = now() + interval '15 days' WHERE id = $1`, [sub.id]);
        const next = (await loadSubscription(sub.id)).next_bill_at;
        assert.equal((await req(path + '-preview', { data, cookie: guest })).status, 403);
        assert.equal((await req(path + '-preview', { data, cookie: b.cookie })).status, 404);
        assert.equal((await req(path + '-preview', { data, key: readOnly.key })).status, 403);
        const response = await preview();
        assert.equal(response.status, 200);
        const offer = await response.json();
        assert.equal(offer.adjustment_cents, sign * 2500);
        assert.equal(offer.period_end, next);
        assert.equal((await loadSubscription(sub.id)).plan_id, from.id);
        const input = { ...data, preview_token: offer.preview_token };
        const idempotency = randomUUID();
        const apply = (body = input, requestKey = idempotency) =>
          req(path + 's', { data: body, key: key.key, idempotency: requestKey });
        const tampered = { ...input, preview_token: input.preview_token.replace(/.$/, input.preview_token.endsWith('A') ? 'B' : 'A') };
        assert.equal((await apply(tampered)).status, 409);
        const [first, second] = await Promise.all([apply(), apply()]);
        assert.deepEqual([first.status, second.status].sort(), [200, 201]);
        const change = await first.json();
        assert.deepEqual(await second.json(), change);
        assert.equal(change.adjustment_cents, offer.adjustment_cents);
        assert.equal((await apply(tampered)).status, 409);
        assert.equal((await preview()).status, 409);
        assert.equal((await loadSubscription(sub.id)).plan_id, to.id);
        assert.equal((await loadSubscription(sub.id)).next_bill_at, next);
        if (sign > 0) {
          const charge = await (await req(`charges/${change.charge_id}`, { key: key.key })).json();
          assert.equal(charge.amount_cents, 2500);
          assert.equal(charge.status, 'pending');
          assert.equal(change.credit_note_id, null);
        } else {
          const { rows: [credit] } = await db.query(
            'SELECT customer_id, remaining_cents FROM credit_notes WHERE merchant_id = $1 AND id = $2', [a.id, change.credit_note_id]);
          assert.deepEqual(credit, { customer_id: customer.id, remaining_cents: 2500 });
          assert.equal(change.charge_id, null);
        }
      }
    });

    await t.test('metered usage closes once at period end and issues a payable invoice', async () => {
      const plan = await item('plans', admin, { ...planData, billing_mode: 'metered', amount_cents: 125 });
      const sub = await item('subscriptions', admin, { plan_id: plan.id, customer_id: customer.id });
      const resource = `subscriptions/${sub.id}/usage-records`;
      const read = await item('api-keys', admin, { name: 'Usage read', scopes: ['read'] });
      const idempotency = randomUUID();
      const record = (quantity: number, requestKey = idempotency) => req(resource, { key: key.key, data: { quantity }, idempotency: requestKey });
      assert.ok(Date.parse(sub.next_bill_at) > Date.parse(sub.created_at));
      assert.equal(sub.current_charge_id, null);
      assert.equal((await req(resource, { cookie: b.cookie })).status, 404);
      assert.equal((await req(resource, { cookie: guest, data: { quantity: 1 }, idempotency })).status, 403);
      assert.equal((await req(resource, { key: read.key, data: { quantity: 1 }, idempotency })).status, 403);
      assert.deepEqual((await Promise.all([record(3), record(3)])).map((response) => response.status).sort(), [200, 201]);
      assert.equal((await record(4)).status, 409);
      assert.equal((await record(2, randomUUID())).status, 201);
      const history = await (await req(resource, { key: read.key })).json();
      assert.deepEqual(history.items.map((row: { quantity: number }) => row.quantity), [2, 3]);
      await db.query(`UPDATE subscriptions SET billing_anchor = now() - interval '1 month' - interval '1 minute',
        next_bill_at = now() - interval '1 minute' WHERE id = $1`, [sub.id]);
      assert.equal((await record(1, randomUUID())).status, 409);
      assert.deepEqual((await Promise.all([runBill(), runBill()])).sort(), [false, true]);
      const billed = await loadSubscription(sub.id);
      const period = (await db.query('SELECT usage_quantity, charge_id FROM subscription_periods WHERE subscription_id = $1', [sub.id])).rows;
      assert.deepEqual(period, [{ usage_quantity: 5, charge_id: billed.current_charge_id }]);
      const hostedResponse = await req(`invoices/${billed.current_charge_id}/hosted`, { key: key.key, method: 'POST' });
      assert.equal(hostedResponse.status, 200);
      const hosted = new URL((await hostedResponse.json()).url).pathname;
      assert.match(await (await fetch(app.url + hosted + '?lang=en')).text(), /Usage: 5 × R\$1\.25/);
      assert.match(await (await fetch(app.url + hosted + '/pdf')).text(), /Consumo: 5 x BRL 1\.25/);
      assert.equal((await checkout(billed.current_charge_id, 'approved')).status, 200);
      assert.equal((await record(3)).status, 200);
      assert.equal((await record(1, randomUUID())).status, 201);
      assert.deepEqual((await db.query('SELECT period_number FROM subscription_usage WHERE subscription_id = $1 ORDER BY period_number', [sub.id])).rows,
        [{ period_number: 0 }, { period_number: 0 }, { period_number: 1 }]);
      assert.equal((await cancel(sub.id)).status, 200);
      await dueNow(sub.id);
      assert.equal(await runBill(), true);
      const final = await loadSubscription(sub.id);
      assert.equal(final.status, 'canceled');
      assert.notEqual(final.current_charge_id, billed.current_charge_id);
      assert.equal((await checkout(final.current_charge_id, 'approved')).status, 200);
      assert.equal((await loadSubscription(sub.id)).status, 'canceled');
    });

    await t.test('sandbox clocks advance subscription dunning and invoice reminders only for their merchant', async () => {
      const clock = 'sandbox-test-clock';
      const readClock = async (cookie: string) => (await req(clock, { cookie })).json();
      const setClock = (frozen_at: string, cookie = a.cookie) => req(clock, { cookie, method: 'PUT', data: { frozen_at } });
      const start = new Date(Date.now() + 86_400_000).toISOString();
      assert.equal((await setClock(start, guest)).status, 403);
      assert.equal((await setClock(start, admin)).status, 403);
      const readKey = await item('api-keys', admin, { name: 'Test clock readonly', scopes: ['read'] });
      assert.equal((await req(clock, { key: readKey.key, method: 'PUT', data: { frozen_at: start } })).status, 403);
      assert.equal((await setClock(start)).status, 200);
      assert.equal((await setClock(start)).status, 200);
      assert.equal((await setClock(new Date(Date.now() - 86_400_000).toISOString())).status, 409);
      assert.deepEqual(await readClock(a.cookie), { frozen_at: start, billing_at: start });
      assert.equal((await readClock(b.cookie)).frozen_at, null);
      const sub = await item('subscriptions', admin, { plan_id: plan.id, customer_id: customer.id });
      assert.equal(sub.next_bill_at, start);
      await runBill();
      const billed = await loadSubscription(sub.id);
      assert.ok(billed.current_charge_id);
      const standalone = await (await req('charges', { key: key.key, data: {
        amount_cents: 1000, method: 'PIX', customer_id: customer.id,
      }, idempotency: randomUUID() })).json();
      const hosted = await (await req(`invoices/${standalone.id}/hosted`, { cookie: admin, method: 'POST' })).json();
      assert.equal(Date.parse(hosted.due_at), Date.parse(start) + 7 * 86_400_000);
      await checkout(billed.current_charge_id, 'declined');
      const failed = await loadSubscription(sub.id);
      assert.equal(Date.parse(failed.dunning_at), Date.parse(start) + 86_400_000);
      assert.equal(await retrySubscriptionOne(db, origin, options.encryptionKey), false);
      assert.equal((await req(clock, { key: key.key, method: 'PUT', data: {
        frozen_at: new Date(Date.parse(start) + 8 * 86_400_000).toISOString(),
      } })).status, 200);
      assert.equal(await retrySubscriptionOne(db, origin, options.encryptionKey), true);
      assert.notEqual((await loadSubscription(sub.id)).current_charge_id, billed.current_charge_id);
      await queueOverdueInvoice(db, origin, options.encryptionKey);
      const { rowCount } = await db.query('SELECT 1 FROM email_outbox WHERE merchant_id = $1 AND id = $2',
        [a.id, 'invoice-overdue:' + standalone.id]);
      assert.equal(rowCount, 1);
    });

    await t.test('merchant dunning settings are authorized, isolated and snapshotted until recovery', async () => {
      const path = 'dunning-settings';
      const original = { retry_hours: [24, 48, 48], grace_hours: 48 };
      const custom = { retry_hours: [2, 4], grace_hours: 6 };
      const zero = { retry_hours: [], grace_hours: 3 };
      const put = (data: object, cookie = a.cookie) => req(path, { cookie, data, method: 'PUT' });
      const read = async (cookie: string) => (await req(path, { cookie })).json();
      assert.deepEqual(await read(a.cookie), original);
      assert.equal((await put(custom, admin)).status, 403);
      assert.equal((await put(custom, currentViewer)).status, 403);
      const reader = await item('api-keys', admin, { name: 'Retry schedule readonly', scopes: ['read'] });
      assert.equal((await req(path, { key: reader.key, method: 'PUT', data: custom })).status, 403);
      for (const invalid of [{ ...custom, retry_hours: [0] }, { ...custom, retry_hours: [1.5] },
        { ...custom, retry_hours: Array(11).fill(2) }, { ...custom, grace_hours: 721 }]) {
        assert.equal((await put(invalid)).status, 400);
      }
      assert.deepEqual(await (await put(custom)).json(), custom);
      assert.deepEqual(await read(b.cookie), original);
      const clock = await (await req('sandbox-test-clock', { cookie: a.cookie })).json();
      const hour = (n: number) => new Date(Date.parse(clock.billing_at) + n * 3_600_000).toISOString();
      const move = async (n: number) => assert.equal((await req('sandbox-test-clock', {
        cookie: a.cookie, method: 'PUT', data: { frozen_at: hour(n) },
      })).status, 200);
      const retryOne = () => retrySubscriptionOne(db, origin, options.encryptionKey);
      const makeFailure = async () => {
        const sub = await item('subscriptions', admin, { plan_id: plan.id, customer_id: customer.id });
        assert.equal(await runBill(), true);
        const billed = await loadSubscription(sub.id);
        assert.equal((await checkout(billed.current_charge_id, 'declined')).status, 200);
        return sub.id;
      };
      const id = await makeFailure();
      assert.equal((await loadSubscription(id)).dunning_at, hour(2));
      assert.equal((await put(zero)).status, 200);
      await move(1);
      assert.equal(await retryOne(), false);
      await move(2);
      assert.deepEqual((await Promise.all([retryOne(), retryOne()])).sort(), [false, true]);
      assert.equal((await loadSubscription(id)).dunning_at, hour(6));
      await move(6);
      assert.equal(await retryOne(), true);
      assert.equal((await loadSubscription(id)).dunning_at, hour(12));
      await move(12);
      assert.equal(await retryOne(), true);
      assert.equal((await loadSubscription(id)).status, 'canceled');
      const withoutRetries = await makeFailure();
      const failed = await loadSubscription(withoutRetries);
      assert.equal(failed.dunning_at, hour(15));
      await move(15);
      assert.equal(await retryOne(), true);
      const canceled = await loadSubscription(withoutRetries);
      assert.equal(canceled.status, 'canceled');
      assert.equal(canceled.current_charge_id, failed.current_charge_id);
      const audit = await db.query("SELECT 1 FROM audit_log WHERE merchant_id = $1 AND action = 'subscription.dunning_settings_updated'", [a.id]);
      assert.equal(audit.rowCount, 2);
    });

    await t.test('subscription pauses suspend billing until manual or scheduled resumption', async () => {
      const plan = await item('plans', admin, { ...planData, trial_days: 2 });
      const sub = await item('subscriptions', admin, { plan_id: plan.id, customer_id: customer.id });
      const started = Date.parse(sub.next_bill_at) - 2 * 86_400_000;
      const frozenAt = (days: number) => new Date(started + days * 86_400_000).toISOString();
      const move = async (days: number) => assert.equal((await req('sandbox-test-clock', {
        cookie: a.cookie, method: 'PUT', data: { frozen_at: frozenAt(days) },
      })).status, 200);
      const base = `subscriptions/${sub.id}`;
      const idempotency = randomUUID();
      const pause = (cookie: string, resume_at: string | null, retry = idempotency) =>
        req(base + '/pause', { cookie, data: { resume_at }, idempotency: retry });
      const readKey = await item('api-keys', admin, { name: 'Pause read only', scopes: ['read'] });
      assert.equal((await req(base + '/pause', { key: readKey.key, data: {}, idempotency })).status, 403);
      assert.equal((await pause(currentViewer, frozenAt(4))).status, 403);
      assert.equal((await pause(b.cookie, frozenAt(4))).status, 404);
      assert.equal((await pause(admin, frozenAt(-1))).status, 400);
      const paused = await pause(admin, frozenAt(4));
      assert.equal(paused.status, 200);
      const state = await paused.json();
      assert.equal(state.resume_at, frozenAt(4));
      assert.deepEqual(await (await pause(admin, frozenAt(4))).json(), state);
      assert.equal((await pause(admin, frozenAt(5))).status, 409);
      await move(3);
      assert.equal(await resumeSubscriptionOne(db), false);
      await runBill();
      assert.equal((await loadSubscription(sub.id)).current_charge_id, null);
      await move(4);
      assert.deepEqual((await Promise.all([resumeSubscriptionOne(db), resumeSubscriptionOne(db)])).sort(), [false, true]);
      const resumed = await loadSubscription(sub.id);
      assert.equal(resumed.paused_at, null);
      assert.equal(resumed.next_bill_at, frozenAt(6));
      assert.equal((await pause(admin, null, randomUUID())).status, 200);
      await move(5);
      const manual = () => req(base + '/resume', { cookie: admin, method: 'POST', idempotency: idempotency + '-resume' });
      const response = await manual();
      assert.equal(response.status, 200);
      const itemState = await response.json();
      assert.equal(itemState.next_bill_at, frozenAt(7));
      assert.deepEqual(await (await manual()).json(), itemState);
      const history = await db.query("SELECT action FROM audit_log WHERE merchant_id = $1 AND target_id = $2 ORDER BY id", [a.id, sub.id]);
      assert.deepEqual(history.rows.map(({ action }) => action),
        ['subscription.paused', 'subscription.resumed', 'subscription.paused', 'subscription.resumed']);
    });

    assert.equal((await req(`members/${adminAccount.user_id}`, { cookie: a.cookie, method: 'PATCH', data: { role: 'owner' } })).status, 204);
    const removals = await Promise.all([req(`members/${a.id}`, { cookie: a.cookie, method: 'DELETE' }),
      req(`members/${adminAccount.user_id}`, { cookie: admin, method: 'PATCH', data: { role: 'viewer' } })]);
    assert.deepEqual(removals.map(({ status }) => status).sort(), [204, 409]);
    const { rows: [count] } = await db.query("SELECT count(*)::int FROM merchant_members WHERE merchant_id = $1 AND role = 'owner'", [a.id]);
    assert.equal(count.count, 1);
  } finally {
    await app.close();
    await db.end();
  }
});
