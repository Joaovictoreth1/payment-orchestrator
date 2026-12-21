import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { migrate, openDatabase, transaction } from '../backend/db.ts';
import { MercadoPago, sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { registerEndpoint } from '../backend/webhooks.ts';

const connection = process.env.TEST_DATABASE_URL;

test('Mercado Pago redeliveries are idempotent across the HTTP route, charge, and outbox', { skip: !connection }, async (t) => {
  const schema = 'mercadopago_webhook_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  const url = new URL(connection!);
  url.searchParams.set('options', [url.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' '));
  const db = openDatabase(url.href);
  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const mercadoSecret = randomBytes(32).toString('hex');
  const merchant = randomUUID();
  const payments = new Map<string, { charge: string; status: 'approved' | 'pending'; failures: number; calls: number }>();
  let concurrency: { id: string; arrivals: number; release: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
  const mercado = new MercadoPago('TEST-webhook-fixture', baseUrl, async (input, options) => {
    const path = new URL(String(input));
    const [, id] = /^\/v1\/payments\/(\d+)$/.exec(path.pathname) ?? [];
    assert.equal(path.origin, 'https://api.mercadopago.com');
    assert.equal(options?.method, 'GET');
    const payment = payments.get(id);
    assert.ok(payment, 'expected a test payment ID');
    payment.calls++;
    if (payment.failures > 0) {
      payment.failures--;
      return new Response(null, { status: 503 });
    }
    if (concurrency?.id === id) {
      if (++concurrency.arrivals === 2) concurrency.release.resolve();
      assert.ok(options?.signal);
      await Promise.race([concurrency.release.promise, once(options.signal, 'abort').then(() => {
        throw new Error('Concurrent deliveries did not reach the upstream fetch together');
      })]);
    }
    return Response.json({ id: Number(id), status: payment.status, external_reference: payment.charge,
      currency_id: 'BRL', transaction_amount: 15.99, payment_method_id: 'pix' });
  });
  const server = createSaasServer({ db, baseUrl, encryptionKey, mercado, mercadoSecret,
    providers: { sandbox: sandbox(baseUrl, encryptionKey), mercado_pago: mercado } });
  t.after(async () => {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await db.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(db);
  await db.query("INSERT INTO merchants (id, email) VALUES ($1, 'merchant@example.test')", [merchant]);
  await transaction(db, (client) => registerEndpoint(client, merchant, new URL('https://merchant.example.test/webhook'), encryptionKey));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `${baseUrl}:${address.port}`;

  async function payment(id: string, failures = 0) {
    const charge = randomUUID();
    await db.query(`
      INSERT INTO charges (id, merchant_id, amount_cents, method, provider, kind, status)
      VALUES ($1, $2, 1599, 'PIX', 'mercado_pago', 'charge', 'pending')`, [charge, merchant]);
    const fixture = { charge, status: 'approved' as 'approved' | 'pending', failures, calls: 0 };
    payments.set(id, fixture);
    return fixture;
  }

  function delivery(id: string, eventId: number, { ts = Date.now(), invalid = false, action = 'payment.updated' } = {}) {
    const requestId = randomUUID();
    const body = JSON.stringify({ id: eventId, live_mode: false, type: 'payment', date_created: new Date(ts).toISOString(),
      user_id: 123456, api_version: 'v1', action, data: { id } });
    const digest = invalid ? '0'.repeat(64) : createHmac('sha256', mercadoSecret).update(`id:${id};request-id:${requestId};ts:${ts};`).digest('hex');
    return () => fetch(`${origin}/webhooks/mercado-pago?data.id=${id}&type=payment`, {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'x-request-id': requestId, 'x-signature': `ts=${ts},v1=${digest}` },
    });
  }

  async function state(charge: string) {
    const { rows: [row] } = await db.query(`
      SELECT status, provider_id,
        ARRAY(SELECT type FROM charge_events WHERE charge_id = $1 ORDER BY id) AS events,
        ARRAY(SELECT payload::jsonb->>'type' FROM webhook_deliveries WHERE charge_id = $1 ORDER BY id) AS outbox,
        (SELECT count(*)::int FROM balance_entries WHERE charge_id = $1) AS sandbox_ledger_entries
      FROM charges WHERE id = $1`, [charge]);
    return row;
  }

  const approved = (id: string) => ({ status: 'approved', provider_id: id,
    events: ['paid'], outbox: ['charge.updated'], sandbox_ledger_entries: 0 });
  const pending = { status: 'pending', provider_id: null, events: [], outbox: [], sandbox_ledger_entries: 0 };
  async function assertAck(response: Response) {
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
  }

  await t.test('acknowledges repeated deliveries and an older pending event without repeating effects', async () => {
    const id = '12345001';
    const fixture = await payment(id);
    const first = delivery(id, 98701, { ts: Math.floor(Date.now() / 1000) * 1000 });
    await assertAck(await first());
    assert.deepEqual(await state(fixture.charge), approved(id));
    await assertAck(await first());
    await assertAck(await delivery(id, 98701)());
    fixture.status = 'pending';
    await assertAck(await delivery(id, 98700, { ts: Date.now() - 10_000, action: 'payment.created' })());
    assert.equal(fixture.calls, 4);
    assert.deepEqual(await state(fixture.charge), approved(id));
  });

  await t.test('two overlapping deliveries emit one paid transition and one outbox item', async () => {
    const id = '12345002';
    const fixture = await payment(id);
    const gate = { id, arrivals: 0, release: Promise.withResolvers<void>() };
    concurrency = gate;
    try {
      const responses = await Promise.all([delivery(id, 98702)(), delivery(id, 98702)()]);
      for (const response of responses) await assertAck(response);
      assert.equal(gate.arrivals, 2);
      assert.deepEqual(await state(fixture.charge), approved(id));
    } finally {
      concurrency = undefined;
    }
  });

  await t.test('rejects an invalid signature, future timestamp and old replay before querying Mercado Pago', async () => {
    const id = '12345003';
    const fixture = await payment(id);
    for (const options of [{ invalid: true }, { ts: Date.now() - 600_000 }, { ts: Date.now() + 600_000 }]) {
      const response = await delivery(id, 98703, options)();
      assert.equal(response.status, 401);
      await response.json();
    }
    assert.equal(fixture.calls, 0);
    assert.deepEqual(await state(fixture.charge), pending);
  });

  await t.test('a transient provider error leaves no effects and redelivery succeeds exactly once', async () => {
    const id = '12345004';
    const fixture = await payment(id, 1);
    const retry = delivery(id, 98704);
    const failed = await retry();
    assert.equal(failed.status, 500);
    await failed.json();
    assert.deepEqual(await state(fixture.charge), pending);
    await assertAck(await retry());
    await assertAck(await retry());
    assert.equal(fixture.calls, 3);
    assert.deepEqual(await state(fixture.charge), approved(id));
  });

  await t.test('acknowledges a valid notification for a payment not tracked locally', async () => {
    const id = '12345005';
    payments.set(id, { charge: randomUUID(), status: 'approved', failures: 0, calls: 0 });
    await assertAck(await delivery(id, 98705)());
  });
});
