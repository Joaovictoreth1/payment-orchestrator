import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { session, signup } from '../backend/auth.ts';
import { billingEmailAmount, defaultBillingEmails, renderBillingEmail } from '../backend/billing-email-render.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sendMailOne } from '../backend/email.ts';
import { queueOverdueInvoice, verifyInvoiceLink } from '../backend/invoices.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { createPaymentClient, PaymentApiError } from '../sdk/index.ts';

test('billing email rendering replaces known tokens once without interpreting markup', () => {
  const output = renderBillingEmail('receipt', { subject: '{{amount}} / {{charge_id}}', intro: '<b>{{amount}}</b>', footer: '' },
    { amount: '{{charge_id}}', charge_id: 'charge-a' }, 'https://example.test/invoice.pdf');
  assert.equal(output.subject, '{{charge_id}} / charge-a');
  assert.match(output.text, /^<b>\{\{charge_id\}\}<\/b>\n\nFatura PDF: https:\/\/example\.test\/invoice\.pdf/);
  assert.match(output.text, /This email does not represent real money\.$/);
});

const database = process.env.TEST_DATABASE_URL;
test('billing templates scope actual receipt and invoice emails to the merchant', { skip: !database }, async (t) => {
  const admin = openDatabase(database!);
  const schema = 'billing_mail_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(database!);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = openDatabase(url.href);
  const key = randomBytes(32);
  const baseUrl = 'http://127.0.0.1';
  const server = createSaasServer({ db, baseUrl, encryptionKey: key, providers: { sandbox: sandbox(baseUrl, key) } });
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
  const path = 'billing-email-templates';
  async function merchant(name: string) {
    const id = (await signup(db, name + '@example.test', 'sandbox-password-123'))!;
    const cookie = 'payment_session=' + await session(db, id);
    const request = (path: string, method = 'GET', data?: object, merchantId = id) => fetch(`${origin}/dashboard/v1/${path}`, {
      method, headers: { Cookie: cookie, 'X-Merchant-Id': merchantId, 'Idempotency-Key': randomUUID(),
        ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data && JSON.stringify(data),
    });
    const issue = async (scopes: string[]) => {
      const response = await request('api-keys', 'POST', { name: scopes.join(', '), scopes });
      assert.equal(response.status, 201);
      return createPaymentClient({ baseUrl: origin, apiKey: (await response.json()).key });
    };
    const customer = await request('customers', 'POST', { name, email: name + '-buyer@example.test' });
    assert.equal(customer.status, 201);
    const buyer = await customer.json();
    const client = await issue(['read', 'billing:write', 'charges:write']);
    const charge = () => client.charges.create({ method: 'PIX', amount_cents: 2590, customer_id: buyer.id }, randomUUID());
    return { id, request, client, charge, issue, buyer };
  }
  const a = await merchant('first');
  const b = await merchant('second');
  assert.deepEqual(await a.client.billingEmailTemplates.list(), defaultBillingEmails);
  const receipt = { kind: 'receipt' as const, subject: 'Receipt {{amount}}', intro: '<b>Paid</b> {{charge_id}}', footer: 'Thank you!' };
  const invoice = { kind: 'invoice' as const, subject: 'Overdue: {{charge_id}}', intro: 'Please pay {{amount}}.', footer: 'Accounts team' };
  const reader = await a.issue(['read']);
  await assert.rejects(reader.billingEmailTemplates.update(receipt), (error) => error instanceof PaymentApiError && error.status === 403);
  assert.equal((await b.request(path, 'PUT', receipt, a.id)).status, 409);
  const member = (await signup(db, 'template-admin@example.test', 'sandbox-password-123'))!;
  await db.query("INSERT INTO merchant_members (merchant_id, user_id, role) VALUES ($1, $2, 'admin')", [a.id, member]);
  const teamSession = await session(db, member);
  await db.query('UPDATE sessions SET merchant_id = $1 WHERE user_id = $2', [a.id, member]);
  assert.equal((await fetch(`${origin}/dashboard/v1/${path}`, { method: 'PUT', body: JSON.stringify(receipt),
    headers: { Cookie: 'payment_session=' + teamSession, 'X-Merchant-Id': a.id, 'Content-Type': 'application/json' } })).status, 403);
  for (const bad of [{ ...receipt, kind: 'other' }, { ...receipt, subject: 'Hey\r\nBcc: other@example.test' },
    { ...receipt, intro: '{{merchant_email}}' }, { ...receipt, footer: '{{amount' }, { ...receipt, footer: 'x'.repeat(1001) },
    { ...receipt, intro: '\u0000' }, { ...receipt, intro: '\ud800' }, { ...receipt, subject: '  ' }]) {
    assert.equal((await a.request(path, 'PUT', bad)).status, 400);
  }
  assert.deepEqual(await a.client.billingEmailTemplates.update(receipt), receipt);
  const saved = await a.request(path, 'PUT', invoice);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), invoice);
  assert.deepEqual(await b.client.billingEmailTemplates.list(), defaultBillingEmails);

  const pay = async (checkoutUrl: string | null | undefined) => {
    assert.ok(checkoutUrl);
    const response = await fetch(origin + new URL(checkoutUrl).pathname, { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) });
    assert.equal(response.status, 200);
  };
  const paid = await a.charge();
  await pay(paid.checkout_url);
  await pay(paid.checkout_url);
  const foreign = await b.charge();
  await pay(foreign.checkout_url);
  const outstanding = await a.charge();
  const hosted = await a.request(`invoices/${outstanding.id}/hosted`, 'POST');
  assert.equal(hosted.status, 201);
  const { due_at } = await hosted.json();
  const afterDue = new Date(Date.parse(due_at) + 1000).toISOString();
  assert.equal((await a.request('sandbox-test-clock', 'PUT', { frozen_at: afterDue })).status, 200);
  assert.deepEqual((await Promise.all([queueOverdueInvoice(db, origin, key), queueOverdueInvoice(db, origin, key)])).sort(), [false, true]);
  assert.equal((await db.query("SELECT 1 FROM audit_log WHERE merchant_id = $1 AND action IN ('billing_email.receipt_updated', 'billing_email.invoice_updated')",
    [a.id])).rowCount, 2);

  const mails: { to: string; subject: string; text: string }[] = [];
  const deliver = () => sendMailOne(db, key, async (mail) => { mails.push(mail); });
  for (let i = 0; i < 3; i++) assert.equal(await deliver(), 'sent');
  assert.equal(await deliver(), undefined);
  const receiptMail = mails.find(({ subject }) => subject === 'Receipt ' + billingEmailAmount(2590))!;
  assert.equal(receiptMail.to, a.buyer.email);
  assert.ok(receiptMail.text.includes('<b>Paid</b> ' + paid.id));
  assert.ok(receiptMail.text.includes('Thank you!'));
  const receiptToken = /\/invoice\/(\S+)/.exec(receiptMail.text)?.[1];
  assert.ok(receiptToken);
  assert.equal(verifyInvoiceLink(key, receiptToken), paid.id);
  const invoiceMail = mails.find(({ subject }) => subject === 'Overdue: ' + outstanding.id)!;
  assert.equal(invoiceMail.to, a.buyer.email);
  assert.ok(invoiceMail.text.includes('Accounts team'));
  const invoiceToken = /\/hosted-invoice\/(\S+)/.exec(invoiceMail.text)?.[1];
  assert.ok(invoiceToken);
  assert.equal(verifyInvoiceLink(key, invoiceToken, Date.now(), 'hosted-invoice'), outstanding.id);
  const foreignMail = mails.find(({ to }) => to === b.buyer.email)!;
  assert.equal(foreignMail.subject, defaultBillingEmails.receipt.subject);
  assert.ok(!foreignMail.text.includes('Thank you!'));
});
