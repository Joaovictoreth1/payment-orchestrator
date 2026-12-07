import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { session, signup } from '../backend/auth.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sendMailOne } from '../backend/email.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';

const database = process.env.TEST_DATABASE_URL;

test('checkout recovery needs consent, rechecks payment, and honors tenant-scoped unsubscribe', { skip: !database }, async (t) => {
  const admin = openDatabase(database!);
  const schema = 'recovery_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(database!);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(db);
  const encryptionKey = randomBytes(32);
  const baseUrl = 'http://127.0.0.1';
  const server = createSaasServer({ db, encryptionKey, baseUrl, providers: { sandbox: sandbox(baseUrl, encryptionKey) } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = baseUrl + ':' + address.port;
  async function merchant(email: string) {
    const id = (await signup(db, email, 'sandbox-password-123'))!;
    const headers = { cookie: 'payment_session=' + await session(db, id), 'x-merchant-id': id };
    return async (path: string, data?: object, expected = data ? 201 : 200) => {
      const response = await fetch(origin + '/dashboard/v1/' + path, {
        headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'idempotency-key': randomUUID() } : {}) },
        method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
      });
      assert.equal(response.status, expected);
      return response.json();
    };
  }
  const dashboard = await merchant('merchant@recovery.example');
  const other = await merchant('other@recovery.example');
  const product = await dashboard('catalog-products', { name: 'Sandbox cart' });
  const price = await dashboard('catalog-prices', { product_id: product.id, currency: 'BRL', amount_cents: 999 });
  const customer = await dashboard('customers', { name: 'Sandbox buyer', email: 'buyer@recovery.example' });
  const create = (customer_id?: string) => dashboard('checkout-sessions', {
    method: 'CARD', customer_id, line_items: [{ price_id: price.id, quantity: 1 }],
  });
  const postCheckout = (link: string, outcome: string) => fetch(origin + new URL(link).pathname + '?lang=en', {
    method: 'POST', body: new URLSearchParams({ outcome }),
  });
  const reminder = (link: string) => postCheckout(link, 'recovery_opt_in');
  const recoveryCount = async () => (await db.query('SELECT count(*)::int AS count FROM checkout_recovery')).rows[0].count;
  const messages: string[] = [];
  const send = () => sendMailOne(db, encryptionKey, async (message) => {
    assert.equal(message.to, 'buyer@recovery.example');
    messages.push(message.text);
  });
  const anonymous = await create();
  await reminder(anonymous.checkout_url);
  assert.equal(await recoveryCount(), 0);
  const cart = await create(customer.id);
  const second = await create(customer.id);
  assert.equal(await send(), undefined);
  await Promise.all([reminder(cart.checkout_url), reminder(cart.checkout_url)]);
  await reminder(second.checkout_url);
  assert.equal(await recoveryCount(), 1);
  assert.equal(await send(), undefined);
  const tracked = await dashboard('checkout-sessions/' + cart.id);
  assert(tracked.recovery_opted_in_at);
  await other('checkout-sessions/' + cart.id, undefined, 404);
  await db.query('UPDATE email_outbox SET next_attempt_at = now() WHERE checkout_recovery_id = $1', [cart.charge_id]);
  assert.equal(await send(), 'sent');
  assert.equal(await send(), undefined);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Continue your test checkout/);
  const { pathname } = new URL(messages[0].match(/https?:\/\/\S+\/checkout-unsubscribe\/\S+/)![0]);
  assert.equal((await fetch(origin + pathname + 'invalid', { method: 'POST' })).status, 404);
  const landing = await fetch(origin + pathname + '?lang=en');
  assert.match(await landing.text(), /<button>Unsubscribe<\/button>/);
  assert.equal((await db.query('SELECT 1 FROM checkout_recovery_unsubscribes')).rowCount, 0);
  assert.equal((await fetch(origin + pathname, { method: 'POST' })).status, 200);
  await db.query("UPDATE checkout_recovery SET opted_in_at = now() - interval '2 days'");
  await reminder(second.checkout_url);
  assert.equal(await recoveryCount(), 1);

  const payer = await dashboard('customers', { name: 'Already paid', email: 'other-buyer@recovery.example' });
  const paid = await create(payer.id);
  await reminder(paid.checkout_url);
  await postCheckout(paid.checkout_url, 'approved');
  await db.query(`UPDATE email_outbox SET next_attempt_at = CASE WHEN checkout_recovery_id IS NULL
    THEN now() + interval '1 day' ELSE now() END`);
  assert.equal(await send(), undefined);
  assert.equal(messages.length, 1);
});
