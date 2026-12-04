import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signDelivery } from '../backend/webhooks.ts';
import { createPaymentClient, PaymentApiError, verifyWebhookSignature } from '../sdk/index.ts';

test('SDK downloads invoice bytes and still reports JSON API errors', async () => {
  const id = 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c';
  let missing = false;
  const pdf = new TextEncoder().encode('%PDF-1.4\n');
  const sdk = createPaymentClient({ baseUrl: 'https://payments.example.test', apiKey: 'sk_test_fixture',
    fetch: async (input, init) => {
      assert.equal(new URL(String(input)).pathname, `/api/v1/invoices/${id}`);
      assert.equal(init?.method, 'GET');
      if (missing) return Response.json({ error: 'Not found' }, { status: 404 });
      return new Response(pdf, { headers: { 'Content-Type': 'application/pdf' } });
    } });
  assert.deepEqual(new Uint8Array(await sdk.invoices.download(id)), pdf);
  missing = true;
  await assert.rejects(sdk.invoices.download(id), (error) =>
    error instanceof PaymentApiError && error.status === 404 && error.message === 'Not found');
});

test('SDK lists disputes and sends evidence and outcomes by dispute ID', async () => {
  const id = 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c';
  const calls: [string | undefined, string, unknown][] = [];
  const sdk = createPaymentClient({ baseUrl: 'https://payments.example.test', apiKey: 'sk_test_fixture',
    fetch: async (input, init) => {
      const { pathname, search } = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push([init?.method, pathname + search, body]);
      if (init?.method === 'GET') return Response.json({ items: [{ id }], next_offset: null });
      return Response.json({ id, ...body });
    } });
  assert.equal((await sdk.disputes.list({ limit: 2, offset: 4 })).next_offset, null);
  assert.equal((await sdk.disputes.submitEvidence(id, { evidence: 'Delivery receipt' })).evidence, 'Delivery receipt');
  assert.equal((await sdk.disputes.resolve(id, { outcome: 'won' })).id, id);
  assert.deepEqual(calls, [
    ['GET', '/api/v1/disputes?limit=2&offset=4', undefined],
    ['POST', `/api/v1/disputes/${id}/evidence`, { evidence: 'Delivery receipt' }],
    ['POST', `/api/v1/disputes/${id}/resolve`, { outcome: 'won' }],
  ]);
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

test('SDK preserves exact balances, pages the statement, and sends idempotent payouts', async () => {
  const balance = { available_cents: '9007199254740993', pending_cents: '250', currency: 'BRL' };
  const id = 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c';
  const calls: string[] = [];
  const sdk = createPaymentClient({ baseUrl: 'http://127.0.0.1:3000', apiKey: 'sk_test_fixture',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push(`${init?.method} ${url.pathname}${url.search}`);
      if (url.pathname.endsWith('/balance')) return Response.json(balance);
      if (url.pathname.endsWith('/balance-entries')) return Response.json({ items: [], next_offset: null });
      assert.equal(new Headers(init?.headers).get('Idempotency-Key'), 'payout-1');
      assert.deepEqual(JSON.parse(String(init?.body)), { amount_cents: 990 });
      return Response.json({ id, amount_cents: 990 }, { status: 201 });
    } });
  assert.deepEqual(await sdk.balance.get(), balance);
  assert.deepEqual(await sdk.balance.listEntries({ limit: 5, offset: 10 }), { items: [], next_offset: null });
  assert.equal((await sdk.payouts.create({ amount_cents: 990 }, 'payout-1')).id, id);
  assert.deepEqual(calls, ['GET /api/v1/balance', 'GET /api/v1/balance-entries?limit=5&offset=10', 'POST /api/v1/payouts']);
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
