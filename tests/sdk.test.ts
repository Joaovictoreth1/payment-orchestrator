import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signDelivery } from '../backend/webhooks.ts';
import { createPaymentClient, PaymentApiError, verifyWebhookSignature } from '../sdk/index.ts';

test('SDK accepts IPv6 loopback sandbox requests', async () => {
  const sdk = createPaymentClient({ baseUrl: 'http://[::1]:3000', apiKey: 'sk_test_fixture',
    fetch: async (input) => {
      assert.equal(String(input), 'http://[::1]:3000/api/v1/charges');
      return Response.json({ items: [], next_offset: null });
    } });
  assert.deepEqual(await sdk.charges.list(), { items: [], next_offset: null });
});

test('SDK forwards recipient cursors without converting them to offsets', async () => {
  const sdk = createPaymentClient({ baseUrl: 'https://payments.example.test', apiKey: 'sk_test_fixture',
    fetch: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/api/v1/recipients');
      assert.equal(url.searchParams.get('limit'), '2');
      assert.equal(url.searchParams.get('after'), 'server.cursor');
      assert.equal(url.searchParams.has('offset'), false);
      return Response.json({ items: [], next_cursor: null, next_offset: null });
    } });
  assert.deepEqual(await sdk.recipients.list({ limit: 2, after: 'server.cursor' }),
    { items: [], next_cursor: null, next_offset: null });
});

test('SDK lists balance entries and disputes with either pagination mode', async () => {
  const requested: string[] = [];
  const sdk = createPaymentClient({ baseUrl: 'https://payments.example.test', apiKey: 'sk_test_fixture',
    fetch: async (input) => {
      const url = new URL(String(input));
      requested.push(url.pathname + url.search);
      return Response.json({ items: [], next_cursor: 'next', next_offset: null });
    } });
  assert.equal((await sdk.balanceEntries.list({ after: 'server.cursor' })).next_cursor, 'next');
  assert.equal((await sdk.disputes.list({ limit: 5, offset: 10 })).next_offset, null);
  assert.deepEqual(requested, ['/api/v1/balance-entries?after=server.cursor', '/api/v1/disputes?limit=5&offset=10']);
});

test('SDK sends typed requests, forwards idempotency, and exposes API errors', async () => {
  const id = 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c';
  const sdk = createPaymentClient({ baseUrl: 'https://payments.example.test', apiKey: 'sk_test_fixture',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('Authorization'), 'Bearer sk_test_fixture');
      assert.equal(init?.redirect, 'error');
      if (url.pathname.endsWith('/refunds')) {
        assert.equal(url.pathname, `/api/v1/charges/${id}/refunds`);
        assert.equal(init?.method, 'POST');
        assert.equal(headers.get('Idempotency-Key'), 'refund-1');
        assert.deepEqual(JSON.parse(String(init?.body)), { amount_cents: 200 });
        return Response.json({ id, amount_cents: 200 }, { status: 201 });
      }
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      assert.equal(url.pathname, '/api/v1/customers');
      assert.equal(url.search, '?limit=2&offset=0');
      return Response.json({ error: 'Try later', code: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '3' } });
    } });
  assert.equal((await sdk.refunds.create(id, { amount_cents: 200 }, 'refund-1')).amount_cents, 200);
  assert.equal(await sdk.coupons.archive(id), undefined);
  await assert.rejects(() => sdk.customers.list({ limit: 2, offset: 0 }), (error) => error instanceof PaymentApiError
    && error.status === 429 && error.code === 'rate_limited' && error.retryAfter === '3');
  await assert.rejects(() => sdk.charges.get('../customers'), /Expected a UUID/);
});

test('SDK archives a coupon without sending a body or expecting JSON', async () => {
  const id = 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c';
  const sdk = createPaymentClient({ baseUrl: 'https://payments.example.test', apiKey: 'sk_test_fixture',
    fetch: async (input, init) => {
      assert.equal(String(input), `https://payments.example.test/api/v1/coupons/${id}`);
      assert.equal(init?.method, 'DELETE');
      assert.equal(init?.body, undefined);
      assert.equal(new Headers(init?.headers).has('Content-Type'), false);
      return new Response(null, { status: 204 });
    } });
  assert.equal(await sdk.coupons.archive(id), undefined);
});

test('SDK opens a sandbox dispute using the charge ID and no request body', async () => {
  const chargeId = 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c';
  const dispute = { charge_id: chargeId, status: 'open', amount_cents: 990 };
  const sdk = createPaymentClient({ baseUrl: 'http://127.0.0.1:3000', apiKey: 'sk_test_fixture',
    fetch: async (input, init) => {
      assert.equal(String(input), `http://127.0.0.1:3000/api/v1/charges/${chargeId}/disputes`);
      assert.equal(init?.method, 'POST');
      assert.equal(init?.body, undefined);
      return Response.json(dispute, { status: 201 });
    } });
  assert.deepEqual(await sdk.disputes.open(chargeId), dispute);
});

test('SDK preserves the HTTP status for a non-JSON upstream response', async () => {
  const sdk = createPaymentClient({ baseUrl: 'https://payments.example.test', apiKey: 'sk_test_fixture',
    fetch: async () => new Response('<h1>Bad Gateway</h1>', { status: 502 }) });
  await assert.rejects(() => sdk.charges.list(), (error) => error instanceof PaymentApiError
    && error.message === 'Payment API returned HTTP 502' && error.status === 502
    && error.retryAfter === null);
});

test('SDK keeps HTTP error metadata when an upstream response has a different error shape', async () => {
  const sdk = createPaymentClient({ baseUrl: 'http://127.0.0.1:3000', apiKey: 'sk_test_fixture',
    fetch: async () => Response.json({ error: { reason: 'maintenance' }, code: 42 },
      { status: 503, headers: { 'Retry-After': '30' } }) });
  await assert.rejects(() => sdk.charges.list(), (error) => error instanceof PaymentApiError
    && error.message === 'Payment API returned HTTP 503' && error.code === undefined
    && error.status === 503 && error.retryAfter === '30');
});

test('SDK creates, lists and retrieves payment links independently of charges', async () => {
  const id = 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c';
  const body = { amount_cents: 2990, method: 'PIX' } as const;
  const calls: [string, string | undefined][] = [];
  const sdk = createPaymentClient({ baseUrl: 'http://127.0.0.1:3000', apiKey: 'sk_test_fixture',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push([url.pathname + url.search, init?.method]);
      if (init?.method === 'POST') {
        assert.deepEqual(JSON.parse(String(init.body)), body);
        assert.equal(new Headers(init.headers).get('Idempotency-Key'), 'link-1');
      }
      return Response.json(url.search ? { items: [{ id }], next_offset: null } : { id });
    } });
  assert.equal((await sdk.paymentLinks.create(body, 'link-1')).id, id);
  assert.equal((await sdk.paymentLinks.list({ limit: 10, offset: 0 })).items[0].id, id);
  assert.equal((await sdk.paymentLinks.get(id)).id, id);
  assert.deepEqual(calls, [
    ['/api/v1/payment-links', 'POST'],
    ['/api/v1/payment-links?limit=10&offset=0', 'GET'],
    [`/api/v1/payment-links/${id}`, 'GET'],
  ]);
});

test('SDK verifies the server webhook format on the original bytes with a timestamp window', async () => {
  const secret = 'whsec_fixture';
  const now = 1_800_000_000;
  const body = '{ "status": "aprovação" }';
  const signature = signDelivery(secret, now, body);
  assert.equal(await verifyWebhookSignature(secret, signature, new TextEncoder().encode(body), { now }), true);
  assert.equal(await verifyWebhookSignature(secret, signature, JSON.stringify(JSON.parse(body)), { now }), false);
  assert.equal(await verifyWebhookSignature(secret, signature, body, { now: now + 301 }), false);
  assert.equal(await verifyWebhookSignature(secret, signature, body, { now: now - 301 }), false);
  assert.equal(await verifyWebhookSignature('wrong', signature, body, { now }), false);
  assert.equal(await verifyWebhookSignature(secret, signature + ',v1=invalid', body, { now }), false);
});
