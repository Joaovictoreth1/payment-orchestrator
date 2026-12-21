import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { session, signup } from '../backend/auth.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sendMailOne } from '../backend/email.ts';
import { configureSandboxLedger, runScheduledPayout, scheduledPayoutMerchants } from '../backend/ledger.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';

const connection = process.env.TEST_DATABASE_URL;
test('sandbox balance settles net entries and serializes payouts against available funds', { skip: !connection }, async (t) => {
  const schema = 'ledger_test_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(db);
  const merchant = (await signup(db, 'merchant@example.test', 'sandbox-password-123'))!;
  const other = (await signup(db, 'other@example.test', 'sandbox-password-123'))!;
  const auth = { cookie: 'payment_session=' + await session(db, merchant), 'x-merchant-id': merchant };
  const otherAuth = { cookie: 'payment_session=' + await session(db, other), 'x-merchant-id': other };
  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const server = createSaasServer({ db, providers: { sandbox: sandbox(baseUrl, encryptionKey) }, baseUrl, encryptionKey });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = `${baseUrl}:${address.port}`;
  const request = (route: string, data?: object, key: string = randomUUID(), headers: Record<string, string> = auth) => fetch(origin + route, {
    headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'idempotency-key': key } : {}) },
    method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
  });
  const dashboard = '/dashboard/v1/';
  const summary = async () => (await request(dashboard + 'balance')).json();
  const customer = await (await request(dashboard + 'customers', { name: 'Cliente', email: 'buyer@example.test' })).json();
  const branding = (data: object | undefined, headers: Record<string, string> = auth) => fetch(origin + dashboard + 'branding', {
    method: data ? 'PUT' : 'GET', headers: { ...headers, ...(data ? { 'content-type': 'application/json' } : {}) }, body: data && JSON.stringify(data),
  });
  const brand = { display_name: 'Loja <Sandbox>', logo_url: 'https://logo.example.test/logo.png?a=1&b=2', color: '#FFFF00' };
  assert.equal((await branding({ ...brand, logo_url: 'http://logo.example.test/logo.png' })).status, 400);
  assert.equal((await branding({ ...brand, logo_url: 'https://user:password@logo.example.test/logo.png' })).status, 400);
  assert.equal((await branding({ ...brand, color: '#ffff00;' })).status, 400);
  assert.equal((await branding(brand)).status, 200);
  assert.equal((await (await branding(undefined, otherAuth)).json()).display_name, 'Orquestrador');
  const portal = await (await request(dashboard + `customers/${customer.id}/portal`, {})).json();
  const portalResponse = await fetch(origin + new URL(portal.url).pathname);
  assert.match(await portalResponse.text(), /Loja &lt;Sandbox&gt;/);
  assert.match(portalResponse.headers.get('content-security-policy')!, /img-src 'self' https:/);
  const englishPortal = await fetch(origin + new URL(portal.url).pathname, { headers: { 'Accept-Language': 'en-US,pt-BR;q=0.5' } });
  assert.equal(englishPortal.headers.get('content-language'), 'en');
  assert.match(await englishPortal.text(), /<h1>Customer portal<\/h1>/);
  assert.match(await (await fetch(origin + '/assets/checkout-brand/ffff00.css')).text(), /background:#ffff00;color:#000/);
  const capture = async () => {
    const response = await request(dashboard + 'charges', { amount_cents: 1000, method: 'PIX', customer_id: customer.id });
    assert.equal(response.status, 201);
    const charge = await response.json();
    for (let attempt = 0; attempt < 2; attempt++) {
      const checkout = await fetch(origin + new URL(charge.checkout_url).pathname, { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) });
      const page = await checkout.text();
      assert.match(page, /Pagamento aprovado/);
      assert.match(page, /Loja &lt;Sandbox&gt;/);
      assert.match(page, /logo\.png\?a=1&amp;b=2/);
    }
    return charge.id as string;
  };
  await configureSandboxLedger(db, '250', '86400');
  const charge = await capture();
  assert.deepEqual(await summary(), { currency: 'BRL', pending_cents: '975', available_cents: '0' });
  assert.equal((await request(dashboard + 'payouts', { amount_cents: 1 })).status, 409);
  const refund = () => request(dashboard + `charges/${charge}/refunds`, { amount_cents: 100 }, 'partial-refund');
  assert.equal((await refund()).status, 201);
  assert.equal((await refund()).status, 200);
  assert.deepEqual(await summary(), { currency: 'BRL', pending_cents: '875', available_cents: '0' });
  await configureSandboxLedger(db, '250', '0');
  const settledCharge = await capture();
  const payout = (key: string, amount = 800) => request(dashboard + 'payouts', { amount_cents: amount }, key);
  const attempts = await Promise.all(['first', 'second'].map(async (key) => ({ key, response: await payout(key) })));
  assert.deepEqual(attempts.map(({ response }) => response.status).sort(), [201, 409]);
  const winningKey = attempts.find(({ response }) => response.status === 201)!.key;
  assert.equal((await payout(winningKey)).status, 200);
  assert.equal((await payout(winningKey, 100)).status, 409);
  assert.deepEqual(await summary(), { currency: 'BRL', pending_cents: '875', available_cents: '175' });
  const { items } = await (await request(dashboard + 'balance-entries')).json();
  assert.deepEqual(items.map(({ kind, amount_cents }: { kind: string; amount_cents: number }) => [kind, amount_cents]),
    [['payout', -800], ['fee', -25], ['capture', 1000], ['refund', -100], ['fee', -25], ['capture', 1000]]);
  for (const entry of items) assert.equal(entry.amount_cents + entry.counter_cents, 0);
  assert.deepEqual(await (await request(dashboard + 'balance-entries', undefined, undefined, otherAuth)).json(),
    { items: [], next_offset: null, next_cursor: null });
  await assert.rejects(db.query('DELETE FROM balance_entries'), /append-only/);
  const readKey = await (await request(dashboard + 'api-keys', { name: 'Read', scopes: ['read'] })).json();
  const denied = await request('/api/v1/payouts', { amount_cents: 1 }, 'no-payout', { authorization: 'Bearer ' + readKey.key });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'insufficient_scope');

  const invoice = await request(dashboard + 'invoices/' + charge);
  assert.equal(invoice.headers.get('content-type'), 'application/pdf');
  assert.match(invoice.headers.get('content-disposition')!, /fatura-sandbox-1\.pdf/);
  const pdf = await invoice.text();
  assert.match(pdf, /^%PDF-1\.4/);
  assert.equal(pdf.slice(Number(/startxref\n(\d+)/.exec(pdf)![1]), -6).startsWith('xref'), true);
  assert.match((await request(dashboard + 'invoices/' + settledCharge)).headers.get('content-disposition')!, /fatura-sandbox-2\.pdf/);
  assert.equal((await request(dashboard + 'invoices/' + charge, undefined, undefined, otherAuth)).status, 404);
  const emailed: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await sendMailOne(db, encryptionKey, async (mail) => { emailed.push(mail.text); }), 'sent');
  }
  const link = /Fatura PDF: (\S+)/.exec(emailed.find((mail) => mail.includes(charge))!)![1];
  const invoicePath = new URL(link).pathname;
  assert.equal(await (await fetch(origin + invoicePath)).text(), pdf);
  assert.equal((await fetch(origin + invoicePath + 'x')).status, 404);

  const disputes = dashboard + 'disputes/';
  const open = (id: string) => request(dashboard + `charges/${id}/disputes`, {});
  const raced = await Promise.all([open(charge), open(charge)]);
  assert.deepEqual(raced.map((response) => response.status).sort(), [200, 201]);
  const dispute = await raced[0].json();
  assert.equal(dispute.amount_cents, 900);
  assert.equal(dispute.status, 'open');
  assert.equal((await summary()).pending_cents, '-25');
  assert.equal((await request(dashboard + `charges/${charge}/refunds`, { amount_cents: 1 })).status, 409);
  assert.equal((await request(disputes + dispute.id + '/evidence', { evidence: 'Recibo entregue' })).status, 200);
  assert.equal((await request(disputes + dispute.id + '/resolve', { outcome: 'won' }, 'wrong-merchant', otherAuth)).status, 404);
  assert.equal((await request(disputes + dispute.id + '/resolve', { outcome: 'won' })).status, 200);
  assert.equal((await summary()).pending_cents, '875');
  assert.equal((await request(disputes + dispute.id + '/resolve', { outcome: 'lost' })).status, 409);

  const lost = await (await open(settledCharge)).json();
  await db.query("UPDATE disputes SET evidence_due_at = now() - interval '1 second' WHERE id = $1", [lost.id]);
  assert.equal((await request(disputes + lost.id + '/evidence', { evidence: 'Fora do prazo' })).status, 409);
  assert.equal((await request(disputes + lost.id + '/resolve', { outcome: 'lost' })).status, 200);
  assert.equal((await summary()).available_cents, '-825');
  const timeline = await db.query<{ type: string }>("SELECT type FROM charge_events WHERE charge_id = $1 AND type LIKE 'dispute.%' ORDER BY id", [charge]);
  assert.deepEqual(timeline.rows.map(({ type }) => type), ['dispute.opened', 'dispute.evidence_submitted', 'dispute.won']);
  await capture();
  assert.equal((await summary()).available_cents, '150');
  assert.deepEqual(scheduledPayoutMerchants(` ${merchant},${merchant} `), [merchant]);
  assert.throws(() => scheduledPayoutMerchants('invalid'), /merchant UUIDs/);
  const scheduled = await Promise.all([runScheduledPayout(db, merchant), runScheduledPayout(db, merchant)]);
  assert.deepEqual(scheduled.flatMap((payout) => payout ? [payout.amount_cents] : []), [150]);
  assert.equal((await summary()).available_cents, '0');
  await capture();
  assert.equal(await runScheduledPayout(db, merchant), undefined);
  assert.equal((await summary()).available_cents, '975');

  const recipient = async (name: string, h = auth) => (await request(dashboard + 'recipients', { name }, randomUUID(), h)).json();
  const splitA = await recipient('Primeiro');
  const splitB = await recipient('Segundo');
  const foreign = await recipient('Outro', otherAuth);
  const splitCharge = (splits: object[]) => request(dashboard + 'charges', { amount_cents: 1000, method: 'PIX', splits });
  const fixed = (recipient_id: string, value: number) => ({ recipient_id, value, kind: 'fixed' });
  assert.equal((await splitCharge([fixed(foreign.id, 100)])).status, 400);
  assert.equal((await splitCharge([fixed(splitA.id, 976)])).status, 400);
  const splits = [fixed(splitA.id, 300), { recipient_id: splitB.id, kind: 'percent', value: 2500 }];
  const splitPayment = await (await splitCharge(splits)).json();
  await configureSandboxLedger(db, '0', '0');
  const paid = await fetch(origin + new URL(splitPayment.checkout_url).pathname, { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) });
  assert.equal(paid.status, 200);
  const available = async () => {
    const { items } = await (await request(dashboard + 'recipients')).json();
    const balances = new Map(items.map((row: { id: string; available_cents: string }) => [row.id, row.available_cents]));
    return [balances.get(splitA.id), balances.get(splitB.id)];
  };
  assert.deepEqual(await available(), ['300', '243']);
  assert.equal((await summary()).available_cents, '1407');
  const refundSplit = (amount_cents: number) => request(dashboard + `charges/${splitPayment.id}/refunds`, { amount_cents });
  assert.equal((await refundSplit(333)).status, 201);
  assert.equal((await refundSplit(167)).status, 201);
  assert.deepEqual(await available(), ['150', '122']);
  const splitDispute = await (await open(splitPayment.id)).json();
  assert.deepEqual(await available(), ['0', '0']);
  assert.equal((await request(disputes + splitDispute.id + '/resolve', { outcome: 'won' })).status, 200);
  assert.deepEqual(await available(), ['150', '122']);
  assert.deepEqual((await Promise.all([refundSplit(200), refundSplit(300)])).map((res) => res.status), [201, 201]);
  assert.deepEqual(await available(), ['0', '0']);
  assert.equal((await summary()).available_cents, '950');
  await assert.rejects(db.query('DELETE FROM recipient_entries'), /append-only/);
  const transfers = await db.query<{ net: string }>(`SELECT (COALESCE(sum(amount_cents), 0) + COALESCE((
    SELECT sum(amount_cents) FROM recipient_entries WHERE charge_id = $1), 0))::text AS net
    FROM balance_entries WHERE charge_id = $1 AND kind LIKE 'split%'`, [splitPayment.id]);
  assert.equal(transfers.rows[0].net, '0');

  const month = await (await request(dashboard + 'plans', { name: 'Monthly', interval: 'month', amount_cents: 1500 })).json();
  const annual = await (await request(dashboard + 'plans', { name: 'Annual', interval: 'year', amount_cents: 12000 })).json();
  const subscribe = async (plan_id: string) => (await request(dashboard + 'subscriptions', { customer_id: customer.id, plan_id })).json();
  await subscribe(month.id);
  const yearly = await subscribe(annual.id);
  const pastDue = await subscribe(month.id);
  const canceled = await subscribe(annual.id);
  await db.query("UPDATE subscriptions SET discount_kind = 'percent', discount_value = 25 WHERE id = $1", [yearly.id]);
  await db.query("UPDATE subscriptions SET created_at = now() - interval '40 days', canceled_at = now(), status = 'canceled' WHERE id = $1", [canceled.id]);
  await db.query("UPDATE subscriptions SET created_at = now() - interval '40 days' WHERE id = $1", [yearly.id]);
  await db.query("UPDATE subscriptions SET status = 'past_due' WHERE id = $1", [pastDue.id]);
  const boleto = await (await request(dashboard + 'charges', { amount_cents: 500, method: 'BOLETO' })).json();
  await fetch(origin + new URL(boleto.checkout_url).pathname, { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) });
  assert.equal((await request(dashboard + `charges/${boleto.id}/refunds`, { amount_cents: 125 })).status, 201);
  const report = await (await request('/api/v1/revenue', undefined, undefined, { authorization: 'Bearer ' + readKey.key })).json();
  assert.equal(report.mrr_cents, '3750');
  assert.equal(report.active_subscriptions, 2);
  assert.equal(report.churn_rate, 0.5);
  assert.equal(report.days.length, 30);
  assert.equal(report.days.at(-1).boleto_cents, '375');
  const otherReport = await (await request(dashboard + 'revenue', undefined, undefined, otherAuth)).json();
  assert.equal(otherReport.mrr_cents, '0');
  assert.equal(otherReport.churn_rate, null);
  assert.equal(otherReport.days.at(-1).boleto_cents, '0');

  await db.query(`
    INSERT INTO balance_entries (merchant_id, kind, source_id, amount_cents, counter_account, available_at, created_at)
    SELECT $1, 'payout', gen_random_uuid(), -1, 'sandbox', now(),
      date_trunc('second', now()) + interval '1 day 0.123456 seconds' + (n / 3) * interval '1 microsecond'
    FROM generate_series(1, 3) n`, [merchant]);
  await db.query(`UPDATE disputes SET created_at = date_trunc('second', now()) + interval '1 day 0.123456 seconds'
    + CASE WHEN id = $2 THEN interval '1 microsecond' ELSE interval '0' END WHERE merchant_id = $1`, [merchant, splitDispute.id]);
  const apiAuth = { authorization: 'Bearer ' + readKey.key };
  const firstPages = new Map<string, string>();
  for (const collection of ['balance-entries', 'disputes']) {
    const list = async (params: URLSearchParams | string, headers = apiAuth) => {
      const response = await request('/api/v1/' + collection + '?' + params, undefined, undefined, headers);
      assert.equal(response.status, 200);
      return response.json();
    };
    const expected = await list('limit=100');
    const start = await list('limit=1&offset=0');
    assert.equal(start.next_offset, 1);
    assert.ok(start.next_cursor);
    firstPages.set(collection, start.next_cursor);
    assert.deepEqual((await list('limit=1&offset=1')).items, expected.items.slice(1, 2));
    const fromCursor = [...start.items];
    let cursor = start.next_cursor;
    for (let index = 1; index < expected.items.length; index++) {
      assert.ok(cursor);
      const result = await list(new URLSearchParams({ limit: '1', after: cursor }));
      assert.equal(result.next_offset, null);
      fromCursor.push(...result.items);
      cursor = result.next_cursor;
    }
    assert.equal(cursor, null);
    assert.deepEqual(fromCursor, expected.items);
    assert.ok(fromCursor.every((item) => !('cursor_timestamp' in item)));
    const target = dashboard + collection + '?';
    const valid = 'after=' + start.next_cursor;
    assert.equal((await request(target + valid, undefined, undefined, otherAuth)).status, 400);
    const tampered = start.next_cursor.slice(0, -1) + (start.next_cursor.endsWith('a') ? 'b' : 'a');
    for (const query of ['after=', 'after=' + tampered, valid + '&offset=0', valid + '&' + valid]) {
      assert.equal((await request(target + query)).status, 400);
    }
  }
  assert.equal((await request(dashboard + 'disputes?after=' + firstPages.get('balance-entries'))).status, 400);
});
