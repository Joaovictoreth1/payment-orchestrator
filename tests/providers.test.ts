import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { MercadoPago, validMercadoSignature, type Payment } from '../backend/providers.ts';
import { endpointUrl, signDelivery } from '../backend/webhooks.ts';

const base = 'https://payments.example.com';
const payment: Payment = { id: 'local-order', amount_cents: 2500, method: 'PIX', payer_email: 'test@example.com' };
const remote = {
  id: 123, status: 'pending', external_reference: payment.id, currency_id: 'BRL',
  transaction_amount: 25, payment_method_id: 'pix',
  point_of_interaction: { transaction_data: { ticket_url: 'https://www.mercadopago.com.br/pix/123' } },
};

test('Mercado Pago refunds against the payment ID with the same provider idempotency key', async () => {
  const adapter = new MercadoPago('TEST-example', base, async (url, options) => {
    assert.equal(url, 'https://api.mercadopago.com/v1/payments/123/refunds');
    assert.equal(options?.method, 'POST');
    assert.equal(new Headers(options?.headers).get('x-idempotency-key'), 'refund-id');
    assert.deepEqual(JSON.parse(String(options?.body)), { amount: 6.25 });
    return Response.json({ id: 456, amount: 6.25, status: 'approved' });
  });
  assert.deepEqual(await adapter.refund('123', 625, 'refund-id'), { status: 'approved', provider_id: '456' });
});

test('Mercado Pago Pix creates a payment, then searches by the same external reference', async () => {
  const fetcher: typeof fetch = async (url, options) => {
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('authorization'), 'Bearer TEST-example');
    if (options?.method === 'POST') {
      assert.equal(url, 'https://api.mercadopago.com/v1/payments');
      assert.equal(headers.get('x-idempotency-key'), payment.id);
      assert.deepEqual(JSON.parse(String(options.body)), {
        transaction_amount: 25, description: 'Cobrança de teste', payment_method_id: 'pix',
        payer: { email: payment.payer_email }, external_reference: payment.id, notification_url: `${base}/webhooks/mercado-pago`,
      });
      return Response.json(remote);
    }
    const search = new URL(String(url));
    assert.equal(search.pathname, '/v1/payments/search');
    assert.equal(search.searchParams.get('external_reference'), payment.id);
    return Response.json({ results: [remote, { ...remote, status: 'approved' }] });
  };
  const adapter = new MercadoPago('TEST-example', base, fetcher);
  const result = await adapter.create(payment);
  assert.deepEqual(result, { status: 'pending', provider_id: '123', checkout_url: remote.point_of_interaction.transaction_data.ticket_url });
  assert.equal((await adapter.reconcile(payment))?.status, 'approved');
});

test('Mercado Pago card uses only a hosted sandbox preference and searches approved payments', async () => {
  const card = { ...payment, method: 'CARD' as const, payer_email: null };
  const checkout = 'https://sandbox.mercadopago.com.br/checkout/v1/redirect';
  const adapter = new MercadoPago('TEST-example', base, async (url, options) => {
    if (options?.method === 'POST') {
      assert.equal(url, 'https://api.mercadopago.com/checkout/preferences');
      const payload = JSON.parse(String(options.body));
      assert.deepEqual(payload.items, [{ title: 'Cobrança de teste', quantity: 1, unit_price: 25, currency_id: 'BRL' }]);
      assert.equal(payload.external_reference, card.id);
      assert.equal(payload.notification_url, `${base}/webhooks/mercado-pago`);
      assert.deepEqual(Object.keys(payload).sort(), ['external_reference', 'items', 'notification_url', 'payment_methods']);
      return Response.json({ id: 'preference', sandbox_init_point: checkout });
    }
    const search = new URL(String(url));
    assert.equal(search.searchParams.get('status'), 'approved');
    return Response.json({ results: [] });
  });
  assert.deepEqual(await adapter.create(card), { status: 'pending', provider_id: 'preference', checkout_url: checkout });
  assert.equal(await adapter.reconcile(card), undefined);
  assert.equal(adapter.webhookResult(card, { ...remote, point_of_interaction: undefined, status: 'rejected', payment_method_id: 'visa' }).status, 'pending');
  assert.throws(() => adapter.webhookResult(card, remote), /Unexpected Mercado Pago payment/);
});

test('Mercado Pago signatures bind the payment ID, request ID and a fresh timestamp', () => {
  const now = 1_760_000_000_000;
  const ts = now / 1000;
  const mac = createHmac('sha256', 'example').update(`id:123;request-id:req;ts:${ts};`).digest('hex');
  const signature = `ts=${ts},v1=${mac}`;
  assert.equal(validMercadoSignature('example', signature, 'req', '123', now), true);
  assert.equal(validMercadoSignature('example', signature, 'req', '124', now), false);
  assert.equal(validMercadoSignature('example', signature, 'other', '123', now), false);
  assert.equal(validMercadoSignature('example', signature, 'req', '123', now + 301_000), false);
});

test('merchant webhook signs the raw body and rejects non-HTTPS and literal destinations', () => {
  const payload = '{"type":"charge.updated"}';
  const mac = createHmac('sha256', 'example').update(`123.${payload}`).digest('hex');
  assert.equal(signDelivery('example', 123, payload), `t=123,v1=${mac}`);
  assert.equal(endpointUrl('https://example.com/hook').href, 'https://example.com/hook');
  for (const url of ['http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://[::1]', 'https://example.com:8443']) {
    assert.throws(() => endpointUrl(url));
  }
});
