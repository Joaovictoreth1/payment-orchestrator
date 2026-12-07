import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { session, signup } from '../backend/auth.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sendMailOne } from '../backend/email.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { queueTrialReminder } from '../backend/subscription-trials.ts';
import { billSubscriptionOne } from '../backend/subscriptions.ts';

const database = process.env.TEST_DATABASE_URL;

test('trial reminders use the merchant clock, respect pauses and send only once', { skip: !database }, async (t) => {
  const admin = openDatabase(database!);
  const schema = 'trials_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(database!);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = openDatabase(url.href);
  const key = randomBytes(32);
  const baseUrl = 'http://127.0.0.1';
  const providers = { sandbox: sandbox(baseUrl, key) };
  const server = createSaasServer({ db, baseUrl, encryptionKey: key, providers });
  t.after(async () => {
    server.close();
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = baseUrl + ':' + address.port;
  async function merchant(email: string) {
    const id = (await signup(db, email, 'sandbox-password-123'))!;
    const cookie = 'payment_session=' + await session(db, id);
    const request = (path: string, data?: object, method = data ? 'POST' : 'GET', apiKey?: string) => fetch(
      `${origin}/${apiKey ? 'api' : 'dashboard'}/v1/${path}`, {
        method, headers: { ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : { Cookie: cookie, 'X-Merchant-Id': id }),
          ...(data ? { 'Content-Type': 'application/json' } : {}), 'Idempotency-Key': randomUUID() },
        body: data && JSON.stringify(data),
      });
    const create = async (path: string, data: object) => {
      const response = await request(path, data);
      assert.equal(response.status, 201);
      return response.json();
    };
    return { id, request, create };
  }
  const a = await merchant('trial-owner@example.test');
  const b = await merchant('other-trial-owner@example.test');
  const start = Math.ceil(Date.now() / 1000) * 1000 + 60_000;
  const at = (day: number) => new Date(start + day * 86_400_000).toISOString();
  const move = async (day: number, account = a) => assert.equal((await account.request('sandbox-test-clock',
    { frozen_at: at(day) }, 'PUT')).status, 200);
  await move(0);
  await move(0, b);
  const planInput = { name: 'Sandbox trial', interval: 'month', amount_cents: 900, trial_days: 5 };
  assert.equal((await a.request('plans', { ...planInput, trial_reminder_days: 6 })).status, 400);
  assert.equal((await a.request('plans', { ...planInput, trial_days: 0, trial_reminder_days: 1 })).status, 400);
  const readOnly = await a.create('api-keys', { name: 'Reader', scopes: ['read'] });
  assert.equal((await a.request('plans', planInput, 'POST', readOnly.key)).status, 403);
  const plan = await a.create('plans', { ...planInput, trial_reminder_days: 2 });
  const freeMetered = await a.create('plans', { ...planInput, billing_mode: 'metered', trial_reminder_days: null });
  const foreignPlan = await b.create('plans', { ...planInput, trial_days: 2 });
  assert.equal(foreignPlan.trial_reminder_days, 2);
  assert.equal(plan.trial_reminder_days, 2);
  assert.equal(freeMetered.trial_reminder_days, null);
  const buyer = await a.create('customers', { name: 'Trial buyer', email: 'trial-buyer@example.test' });
  const foreignBuyer = await b.create('customers', { name: 'Foreign buyer', email: 'foreign-trial-buyer@example.test' });
  assert.equal((await a.request('subscriptions', { plan_id: foreignPlan.id, customer_id: buyer.id })).status, 404);
  const sub = await a.create('subscriptions', { plan_id: plan.id, customer_id: buyer.id });
  const metered = await a.create('subscriptions', { plan_id: freeMetered.id, customer_id: buyer.id });
  const foreign = await b.create('subscriptions', { plan_id: foreignPlan.id, customer_id: foreignBuyer.id });
  await b.request(`subscriptions/${foreign.id}/cancel`, undefined, 'POST');
  const path = 'subscriptions/' + sub.id;
  const load = async (id: string) => (await a.request('subscriptions/' + id)).json();
  const bill = () => billSubscriptionOne(db, baseUrl, key);
  const queue = () => queueTrialReminder(db, key);
  assert.equal(sub.trial_ends_at, at(5));
  assert.equal(sub.next_bill_at, at(5));
  assert.equal(metered.trial_ends_at, at(5));
  assert.ok(Date.parse(metered.next_bill_at) > Date.parse(at(5)));
  assert.equal((await a.request(`subscriptions/${metered.id}/usage-records`, { quantity: 1 })).status, 409);
  assert.equal((await a.request(`subscriptions/${metered.id}/cancel`, undefined, 'POST')).status, 200);
  assert.equal(await queue(), false);
  assert.equal(await bill(), false);
  await move(3);
  assert.deepEqual((await Promise.all([queue(), queue()])).sort(), [false, true]);
  const { rows: [message] } = await db.query('SELECT merchant_id, message_ciphertext FROM email_outbox WHERE trial_subscription_id = $1', [sub.id]);
  assert.equal(message.merchant_id, a.id);
  assert.ok(!message.message_ciphertext.includes(buyer.email));
  assert.equal((await a.request(path + '/pause', {})).status, 200);
  await move(4);
  const sent: string[] = [];
  const deliver = () => sendMailOne(db, key, async ({ to, text }) => {
    assert.equal(to, buyer.email);
    assert.match(text, /Your sandbox trial ends soon/);
    sent.push(to);
  });
  assert.equal(await deliver(), undefined);
  assert.equal((await a.request(path + '/resume', undefined, 'POST')).status, 200);
  assert.equal((await load(sub.id)).trial_ends_at, at(6));
  assert.equal(await deliver(), 'sent');
  assert.equal(await queue(), false);
  assert.equal(await deliver(), undefined);
  assert.deepEqual(sent, [buyer.email]);
  await move(5);
  assert.equal(await bill(), true);
  assert.equal((await load(metered.id)).status, 'canceled');
  assert.equal((await load(metered.id)).current_charge_id, null);
  assert.equal((await load(sub.id)).current_charge_id, null);
  await move(6);
  assert.equal(await bill(), true);
  assert.ok((await load(sub.id)).current_charge_id);
  assert.equal(await queue(), false);
});
