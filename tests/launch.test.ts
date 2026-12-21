import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, session as issueSession, signup } from '../backend/auth.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sendMailOne, smtp } from '../backend/email.ts';
import { sandbox } from '../backend/providers.ts';
import { createSaasServer } from '../backend/saas.ts';
import { configureReceiptLimits, pruneReceiptQuota } from '../backend/receipts.ts';
import { createInvite } from '../backend/teams.ts';
import { validateAccess } from '../frontend/dashboard-data.ts';
import { totp } from '../backend/totp.ts';
import { parseTrustProxy } from '../backend/trusted-proxy.ts';
import { deliverOne, signDelivery } from '../backend/webhooks.ts';
import { runWorkerRoutines, startWorker } from '../backend/worker.ts';

test('TOTP matches the RFC 6238 SHA-1 vectors', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  for (const [seconds, expected] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
    [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']] as const) {
    assert.equal(totp(secret, Math.floor(seconds / 30), 8), expected);
  }
});

test('SMTP rejects a previously queued recipient that is not a single mailbox', async () => {
  const send = smtp('smtp://127.0.0.1:1', 'sender@example.test')!;
  await assert.rejects(send({ to: 'billing,team@example.test', subject: 'Fixture', text: 'Fixture', messageId: '<fixture@example.test>' }), /^Error: Invalid email recipient$/);
});

test('SMTP connects to an IPv6 literal', async (t) => {
  const server = createServer((socket) => socket.end('554 Fixture reached\r\n'));
  server.listen(0, '::1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const send = smtp(`smtp://[::1]:${address.port}`, 'sender@example.test')!;
  await assert.rejects(send({ to: 'payer@example.test', subject: 'Fixture', text: 'Fixture', messageId: '<fixture@example.test>' }),
    { responseCode: 554 });
});

const connection = process.env.TEST_DATABASE_URL;

test('worker reports each failing routine without leaking errors or stopping siblings', async () => {
  const events: unknown[] = [];
  const log = (entry: unknown) => events.push(entry);
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const cycle = runWorkerRoutines({
    charge_reconciliation: () => { throw new Error('private input'); },
    refund_reconciliation: async () => { throw new Error('private input'); },
    webhook_delivery: () => { started.resolve(); return release.promise; },
  }, log);
  await started.promise;
  release.resolve();
  assert.equal(await cycle, false);
  assert.deepEqual(events, [
    { event: 'worker_routine_failed', routine: 'charge_reconciliation' },
    { event: 'worker_routine_failed', routine: 'refund_reconciliation' },
  ]);
  assert.equal(await runWorkerRoutines({ webhook_delivery: () => undefined }, log), true);
  assert.equal(events.length, 2);
});

test('worker advances other jobs while SMTP is in flight and waits for mail at shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const mail = Promise.withResolvers<void>();
  let ticks = 0;
  let sends = 0;
  const stop = startWorker(async () => { ticks++; }, async () => { sends++; await mail.promise; });
  try {
    t.mock.timers.tick(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ticks, 2);
    assert.equal(sends, 1);
    let stopped = false;
    const shutdown = stop().then(() => { stopped = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(stopped, false);
    mail.resolve();
    await shutdown;
    assert.equal(stopped, true);
  } finally {
    mail.resolve();
    await stop();
  }
});

test('an in-flight webhook does not stall core cycles or SMTP and is drained on shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const webhook = Promise.withResolvers<void>();
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  let reconciliations = 0;
  let sends = 0;
  let deliveries = 0;
  const stop = startWorker(
    async () => { reconciliations++; },
    async () => { sends++; },
    async () => { deliveries++; await webhook.promise; },
  );
  try {
    t.mock.timers.tick(1_000);
    await flush();
    t.mock.timers.tick(1_000);
    await flush();
    assert.equal(reconciliations, 2);
    assert.equal(sends, 2);
    assert.equal(deliveries, 1);
    let drained = false;
    const shutdown = stop().then(() => { drained = true; });
    t.mock.timers.tick(1_000);
    await flush();
    assert.equal(reconciliations, 2);
    assert.equal(sends, 2);
    assert.equal(drained, false);
    webhook.resolve();
    await shutdown;
    assert.equal(drained, true);
  } finally {
    webhook.resolve();
    await stop();
  }
});

test('launch routes, account step-up, delivery and health telemetry', { skip: !connection }, async (t) => {
  const schema = 'launch_test_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', [url.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' '));
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(db);
  const encryptedWith = randomBytes(32);
  const token = randomBytes(32).toString('hex');
  const logs: Record<string, unknown>[] = [];
  const baseUrl = 'https://example.test';
  const server = createSaasServer({ db, providers: { sandbox: sandbox(baseUrl, encryptedWith) }, baseUrl, encryptionKey: encryptedWith,
    dashboardDir: join(import.meta.dirname, '../frontend'), trustProxy: parseTrustProxy('127.0.0.1/32'),
    metricsToken: token, log: (entry) => logs.push(entry) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const request = (path: string, method = 'GET', data?: object, headers: Record<string, string> = {}) => fetch(origin + path, {
    method, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers },
    body: data ? JSON.stringify(data) : undefined, redirect: 'manual',
  });
  const landing = await request('/?sensitive=private@example.test', 'GET', undefined, { 'x-request-id': 'not-for-logs' });
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /og:title.*Pagamentos sandbox/);
  assert.equal(landing.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.equal(landing.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(landing.headers.get('referrer-policy'), 'no-referrer');
  assert.match(landing.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal(logs[0].request_id, landing.headers.get('x-request-id'));
  assert.doesNotMatch(JSON.stringify(logs), /private@example\.test|not-for-logs/);
  assert.match(await (await request('/app')).text(), /id="root"/);
  assert.equal((await request('/?screen=charges&selected=test')).headers.get('location'), '/app?screen=charges&selected=test');
  assert.equal((await request('/metrics')).status, 401);
  assert.equal((await request('/metrics', 'GET', undefined, { authorization: 'Bearer wrong' })).status, 401);

  const auth = { email: 'launch@example.test', password: 'sandbox-password-123' };
  const user = (await signup(db, auth.email, auth.password))!;
  const login = (code?: string) => request('/dashboard/v1/login', 'POST', { ...auth, ...(code ? { code } : {}) });
  const cookie = (r: Response) => ({ cookie: r.headers.get('set-cookie')!.split(';')[0] });
  const oldSession = cookie(await login());
  const session = cookie(await login());
  const factor = (action: string, data: object) => request(`/dashboard/v1/2fa/${action}`, 'POST', data, session);
  const enrollment = await (await factor('start', { password: auth.password })).json();
  assert.match(enrollment.uri, /otpauth:\/\/totp\//);
  const step = Math.floor(Date.now() / 30_000);
  const code = totp(enrollment.secret, step);
  const confirmation = await factor('confirm', { code });
  assert.equal(confirmation.status, 200);
  const { recovery_codes: backups } = await confirmation.json();
  const { rows: [stored] } = await db.query('SELECT secret_ciphertext, backups FROM user_totp WHERE user_id = $1', [user]);
  assert(!stored.secret_ciphertext.includes(enrollment.secret));
  assert.deepEqual(stored.backups, backups.map(digest));
  assert.equal((await request('/dashboard/v1/me', 'GET', undefined, oldSession)).status, 401);
  const noFactor = await login();
  assert.equal(noFactor.status, 401);
  assert.equal(noFactor.headers.get('set-cookie'), null);
  assert.equal(noFactor.headers.get('content-language'), 'pt-BR');
  assert.deepEqual(await noFactor.json(), { code: 'totp_required', error: 'Código inválido ou necessário. Use um código novo.' });
  assert.equal((await login(code)).status, 401);
  assert.equal((await login(backups[0])).status, 200);
  assert.equal((await login(backups[0])).status, 401);

  const merchant = { ...session, 'x-merchant-id': user };
  const malformedRecipient = 'billing,team@example.test';
  for (const [resource, body] of [
    ['invites', { email: malformedRecipient, role: 'viewer' }],
    ['customers', { email: malformedRecipient, name: 'Sandbox' }],
    ['charges', { payer_email: malformedRecipient, provider: 'mercado_pago', amount_cents: 1500, method: 'PIX' }],
  ] as const) {
    const response = await request('/dashboard/v1/' + resource, 'POST', body, { ...merchant, 'idempotency-key': 'invalid-recipient', 'accept-language': 'en' });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Invalid email');
  }
  const endpoint = await request('/dashboard/v1/webhook-endpoints', 'POST', { url: 'https://hooks.example.test/' }, merchant);
  assert.equal(endpoint.status, 201);
  const scopedEndpoint = await endpoint.json();
  const invite = await request('/dashboard/v1/invites', 'POST', { email: 'invite@example.test', role: 'viewer' }, merchant);
  assert.equal(invite.status, 201);
  assert.equal(new URL((await invite.json()).url).pathname, '/app');
  const customer = await request('/dashboard/v1/customers', 'POST', { email: 'payer@example.test', name: 'Sandbox' }, merchant);
  const charge = await request('/dashboard/v1/charges', 'POST',
    { amount_cents: 1500, method: 'PIX', customer_id: (await customer.json()).id }, { ...merchant, 'idempotency-key': 'launch' });
  assert.equal(charge.status, 201);
  const checkout = new URL((await charge.json()).checkout_url).pathname;
  for (let i = 0; i < 2; i++) {
    assert.match(await (await fetch(origin + checkout, { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) })).text(),
      /Pagamento aprovado/);
  }
  assert.equal(await sendMailOne(db, encryptedWith), undefined);
  let retriedId: string | undefined;
  assert.equal(await sendMailOne(db, encryptedWith, async ({ messageId }) => {
    retriedId = messageId;
    throw Object.assign(new Error('SMTP temporary rejection'), { responseCode: 451 });
  }), 'retry');
  const { rows: queued } = await db.query('SELECT id, attempts, next_attempt_at > now() AS delayed, message_ciphertext FROM email_outbox');
  assert.equal(queued.length, 2);
  assert.equal(queued.filter((row) => row.attempts === 1 && row.delayed).length, 1);
  assert(!JSON.stringify(queued).includes('@example.test'));
  await db.query('UPDATE email_outbox SET next_attempt_at = now()');
  const received: string[] = [];
  const ids: string[] = [];
  const send = async (mail: { to: string; messageId: string }) => { received.push(mail.to); ids.push(mail.messageId); };
  await Promise.all([sendMailOne(db, encryptedWith, send), sendMailOne(db, encryptedWith, send)]);
  assert.deepEqual(received.sort(), ['invite@example.test', 'payer@example.test']);
  assert(ids.includes(retriedId!));
  const uncertain = await request('/dashboard/v1/invites', 'POST', { email: 'ambiguous@example.test', role: 'viewer' }, merchant);
  assert.equal(uncertain.status, 201);
  let uncertainId: string | undefined;
  assert.equal(await sendMailOne(db, encryptedWith, async ({ messageId }) => {
    uncertainId = messageId;
    const state = await db.query('SELECT 1 FROM email_outbox WHERE sending_at IS NOT NULL AND sent_at IS NULL');
    assert.equal(state.rowCount, 1);
    throw new Error('Connection lost before acknowledgement');
  }), 'retry');
  assert.equal(await sendMailOne(db, encryptedWith, send), undefined);
  assert.equal((await db.query('SELECT 1 FROM email_outbox WHERE sending_at IS NOT NULL AND sent_at IS NULL')).rowCount, 0);
  await t.test('SMTP retries an accepted message if writing the acknowledgement fails', async () => {
    const { rows: [job] } = await db.query<{ id: string }>('SELECT id FROM email_outbox WHERE sent_at IS NULL');
    await db.query('UPDATE email_outbox SET next_attempt_at = now() WHERE id = $1', [job.id]);
    await db.query('ALTER TABLE email_outbox ADD CONSTRAINT test_mail_write CHECK (sent_at IS NULL) NOT VALID');
    const accepted: string[] = [];
    const receiver = async ({ messageId }: { messageId: string }) => {
      accepted.push(messageId);
      assert.equal(await sendMailOne(db, encryptedWith, () => assert.fail('active SMTP lease was reclaimed')), undefined);
    };
    await assert.rejects(sendMailOne(db, encryptedWith, receiver), /test_mail_write/);
    await db.query('ALTER TABLE email_outbox DROP CONSTRAINT test_mail_write');
    await db.query('UPDATE email_outbox SET next_attempt_at = now() WHERE id = $1', [job.id]);
    assert.equal(await sendMailOne(db, encryptedWith, () => assert.fail('unexpired SMTP lease was reclaimed')), undefined);
    await db.query("UPDATE email_outbox SET sending_at = now() - interval '3 minutes', attempts = 7 WHERE id = $1", [job.id]);
    assert.equal(await sendMailOne(db, encryptedWith, async (message) => {
      await receiver(message);
      throw new Error('No SMTP acknowledgement');
    }), 'failed');
    assert.ok(uncertainId);
    assert.deepEqual(accepted, [uncertainId, uncertainId]);
    assert.equal(await sendMailOne(db, encryptedWith, () => assert.fail('SMTP attempt limit exceeded')), undefined);
    const { rows: [final] } = await db.query('SELECT attempts, sending_at, sent_at FROM email_outbox WHERE id = $1', [job.id]);
    assert.deepEqual(final, { attempts: 8, sending_at: null, sent_at: null });
  });
  assert.equal(await deliverOne(db, encryptedWith, async () => 204), true);
  assert.equal(await deliverOne(db, encryptedWith, async () => 503), true);
  const scrape = await request('/metrics', 'GET', undefined, { authorization: 'Bearer ' + token });
  const metrics = await scrape.text();
  assert.match(metrics, /payment_http_request_duration_seconds_bucket\{le="\+Inf"\} \d+/);
  assert.match(metrics, /payment_charge_status_total\{status="approved"\} 1/);
  assert.match(metrics, /payment_webhook_delivery_total\{outcome="delivered"\} 1/);
  assert.match(metrics, /payment_webhook_delivery_total\{outcome="failed"\} 1/);
  assert.match(metrics, /payment_worker_lag_seconds [\d.]+/);

  await t.test('webhook retries a committed claim with the same signed event key after losing its acknowledgement', async () => {
    const { rows: [job] } = await db.query<{ id: string }>('SELECT id FROM webhook_deliveries WHERE last_status = 503');
    await db.query("UPDATE webhook_deliveries SET next_attempt_at = now() + interval '1 hour' WHERE id <> $1 AND delivered_at IS NULL", [job.id]);
    await db.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1', [job.id]);
    await db.query('ALTER TABLE webhook_deliveries ADD CONSTRAINT test_hook_write CHECK (delivered_at IS NULL) NOT VALID');
    const deliveries: string[] = [];
    const processed = new Set<string>();
    const receiver = async (_url: string, payload: string, signature: string, eventId: string) => {
      const timestamp = Number(signature.match(/^t=(\d+)/)?.[1]);
      assert.equal(signature, signDelivery(scopedEndpoint.secret, timestamp, payload));
      assert.equal(eventId, JSON.parse(payload).id);
      assert.ok(eventId);
      const { rowCount } = await db.query('SELECT 1 FROM webhook_deliveries WHERE id = $1 FOR UPDATE NOWAIT', [job.id]);
      assert.equal(rowCount, 1);
      assert.equal(await deliverOne(db, encryptedWith, () => assert.fail('active webhook lease was reclaimed')), false);
      deliveries.push(eventId);
      processed.add(eventId);
      return 204;
    };
    try {
      await assert.rejects(deliverOne(db, encryptedWith, receiver), /test_hook_write/);
    } finally {
      await db.query('ALTER TABLE webhook_deliveries DROP CONSTRAINT test_hook_write');
    }
    await db.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1', [job.id]);
    assert.equal(await deliverOne(db, encryptedWith, () => assert.fail('unexpired webhook lease was reclaimed')), false);
    await db.query('UPDATE webhook_deliveries SET lease_expires_at = now() WHERE id = $1', [job.id]);
    assert.equal(await deliverOne(db, encryptedWith, receiver), true);
    assert.equal(deliveries.length, 2);
    assert.equal(processed.size, 1);
    const { rows: [final] } = await db.query('SELECT attempts, delivered_at, lease_expires_at FROM webhook_deliveries WHERE id = $1', [job.id]);
    assert.equal(final.attempts, 3);
    assert.ok(final.delivered_at);
    assert.equal(final.lease_expires_at, null);
  });
  await t.test('the last webhook claim consumes the attempt even if finalization fails', async () => {
    const { rows: [job] } = await db.query<{ id: string }>('SELECT id FROM webhook_deliveries WHERE last_status = 204 LIMIT 1');
    await db.query('UPDATE webhook_deliveries SET attempts = 5, delivered_at = NULL, next_attempt_at = now() WHERE id = $1', [job.id]);
    await db.query('ALTER TABLE webhook_deliveries ADD CONSTRAINT test_hook_write CHECK (delivered_at IS NULL) NOT VALID');
    await assert.rejects(deliverOne(db, encryptedWith, async () => 204), /test_hook_write/);
    await db.query('ALTER TABLE webhook_deliveries DROP CONSTRAINT test_hook_write');
    await db.query('UPDATE webhook_deliveries SET lease_expires_at = now(), next_attempt_at = now() WHERE id = $1', [job.id]);
    assert.equal(await deliverOne(db, encryptedWith, () => assert.fail('webhook attempt limit exceeded')), false);
  });

  await configureReceiptLimits(db, '4', '3');
  const customerFor = async (email: string, headers: Record<string, string>) => {
    const response = await request('/dashboard/v1/customers', 'POST', { email, name: 'Sandbox' }, headers);
    assert.equal(response.status, 201);
    return (await response.json()).id as string;
  };
  const approve = async (customer_id: string, headers: Record<string, string>) => {
    const response = await request('/dashboard/v1/charges', 'POST',
      { amount_cents: 1500, method: 'PIX', customer_id }, { ...headers, 'idempotency-key': randomUUID() });
    assert.equal(response.status, 201);
    const payment = await response.json();
    const paid = await fetch(origin + new URL(payment.checkout_url).pathname,
      { method: 'POST', body: new URLSearchParams({ outcome: 'approved' }) });
    assert.equal(paid.status, 200);
    assert.match(await paid.text(), /Pagamento aprovado/);
    return payment.id as string;
  };
  const repeatedPayer = await customerFor('repeated@example.test', merchant);
  const approved = await Promise.all(Array.from({ length: 4 }, () => approve(repeatedPayer, merchant)));
  const receipts = async (charges: string[]) => (await db.query('SELECT id FROM email_outbox WHERE id = ANY($1)',
    [charges.map((id) => 'receipt:' + id)])).rows.map(({ id }) => id.slice('receipt:'.length));
  const delivered = await receipts(approved);
  assert.equal(delivered.length, 3);
  const accountLimited = await approve(await customerFor('different@example.test', merchant), merchant);
  assert.deepEqual(await receipts([accountLimited]), []);

  const anotherSignup = await request('/dashboard/v1/signup', 'POST', { ...auth, email: 'another@example.test' },
    { 'x-forwarded-for': '192.0.2.5' });
  assert.equal(anotherSignup.status, 201);
  const another = { ...cookie(anotherSignup), 'x-merchant-id': (await anotherSignup.json()).id };
  const sameRecipient = await customerFor('REPEATED@example.test', another);
  const recipientLimited = await approve(sameRecipient, another);
  assert.deepEqual(await receipts([recipientLimited]), []);
  const { rows: skipped } = await db.query(
    "SELECT actor_kind, target_id, ip FROM audit_log WHERE action = 'receipt.quota_skipped'");
  assert.deepEqual(skipped.map(({ target_id }) => target_id).sort(),
    [approved.find((id) => !delivered.includes(id)), accountLimited, recipientLimited].sort());
  assert(skipped.every(({ actor_kind, ip }) => actor_kind === 'system' && ip === null));
  await db.query("UPDATE sandbox_receipt_quota SET queued_at = statement_timestamp() - interval '24 hours'");
  const afterWindow = await approve(sameRecipient, another);
  assert.deepEqual(await receipts([afterWindow]), [afterWindow]);
  await pruneReceiptQuota(db);
  assert.equal((await db.query('SELECT 1 FROM sandbox_receipt_quota')).rowCount, 1);

  const inviter = (await signup(db, 'inviter@example.test', auth.password))!;
  const invitation = (await createInvite(db, inviter, { id: inviter, kind: 'user', ip: null }, auth.email, 'viewer', baseUrl, encryptedWith))!;
  assert('url' in invitation);
  const inviteToken = new URL(invitation.url).hash.slice('#invite='.length);
  const accept = (code?: string) => request('/dashboard/v1/accept-invite', 'POST', { token: inviteToken, ...(code ? { code } : {}) }, session);
  const noInviteFactor = await accept();
  assert.equal(noInviteFactor.status, 401);
  assert.equal(noInviteFactor.headers.get('set-cookie'), null);
  assert.equal((await noInviteFactor.json()).code, 'totp_required');
  assert.equal((await db.query('SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2', [inviter, user])).rowCount, 0);
  assert.equal((await accept(backups[0])).status, 401);
  assert.equal((await accept(backups[2])).status, 200);
  assert.equal((await db.query('SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2', [inviter, user])).rowCount, 1);

  assert.equal((await factor('disable', { password: 'wrong', code })).status, 401);
  assert.equal((await factor('disable', { password: auth.password, code: backups[1] })).status, 401);
  assert.equal((await factor('disable', { password: auth.password, code: totp(enrollment.secret, step + 1) })).status, 204);
  assert.equal((await login()).status, 200);
  const factorAttempts = async (address: string) => request('/dashboard/v1/2fa/confirm', 'POST', { code: 'invalid' },
    { cookie: 'payment_session=' + await issueSession(db, inviter), 'x-forwarded-for': address });
  for (let i = 0; i < 10; i++) assert.equal((await factorAttempts('192.0.2.1')).status, 401);
  const accountBlocked = await factorAttempts('192.0.2.2');
  assert.equal(accountBlocked.status, 429);
  assert(Number(accountBlocked.headers.get('retry-after')) >= 1);
  assert.equal((await request('/dashboard/v1/2fa/confirm', 'POST', { code: 'invalid' },
    { ...session, 'x-forwarded-for': '192.0.2.2' })).status, 401);
  let blocked: Response | undefined;
  for (let i = 0; i < 17; i++) {
    const result = await request('/dashboard/v1/2fa/confirm', 'POST', { code: '000000' },
      { ...session, 'x-forwarded-for': '192.0.2.1' });
    if (result.status === 429) { blocked = result; break; }
  }
  assert(blocked);
  assert(Number(blocked.headers.get('retry-after')) >= 1);
  assert.match(blocked.headers.get('ratelimit')!, /r=0/);

  const addKey = async (name: string) => (await (await request('/dashboard/v1/api-keys', 'POST', { name }, merchant)).json()).key;
  const firstKey = await addKey('launch A');
  const secondKey = await addKey('launch B');
  const ttl = new Date(Date.now() + 3_600_000).toISOString();
  const limitedKey = await (await request('/dashboard/v1/api-keys', 'POST', { name: 'Read only', scopes: ['read'], expires_at: ttl }, merchant)).json();
  assert.deepEqual(limitedKey.scopes, ['read']);
  assert.equal(limitedKey.expires_at, ttl);
  const scopedHeaders = { authorization: 'Bearer ' + limitedKey.key, 'idempotency-key': 'scope' };
  const denied = await request('/api/v1/charges', 'POST', { amount_cents: 500, method: 'PIX' }, scopedHeaders);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'insufficient_scope');
  assert.equal((await request('/api/v1/charges', 'GET', undefined, scopedHeaders)).status, 200);
  assert.equal((await request('/api/v1/webhook-endpoints', 'GET', undefined, scopedHeaders)).status, 403);
  const webhookKey = await (await request('/dashboard/v1/api-keys', 'POST', { name: 'List webhooks', scopes: ['webhooks:read'] }, merchant)).json();
  const webhookHeaders = { authorization: 'Bearer ' + webhookKey.key };
  const webhooks = await request('/api/v1/webhook-endpoints', 'GET', undefined, webhookHeaders);
  assert.equal(webhooks.status, 200);
  assert.deepEqual(await webhooks.json(), [{ id: scopedEndpoint.id, url: 'https://hooks.example.test/', created_at: scopedEndpoint.created_at, disabled_at: null }]);
  assert.equal((await request('/api/v1/webhook-endpoints', 'POST', { url: 'https://example.test/new' }, webhookHeaders)).status, 404);
  const listed = await (await request('/dashboard/v1/api-keys', 'GET', undefined, merchant)).json();
  assert.deepEqual(listed.find((row: { id: string }) => row.id === limitedKey.id).scopes, ['read']);
  await db.query("UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [limitedKey.id]);
  assert.equal((await request('/api/v1/charges', 'GET', undefined, scopedHeaders)).status, 401);
  const getCharges = (key: string) => request('/api/v1/charges', 'GET', undefined, { authorization: 'Bearer ' + key });
  for (let i = 0; i < 120; i++) assert.equal((await getCharges(firstKey)).status, 200);
  const rate = await getCharges(firstKey);
  assert.equal(rate.status, 429);
  assert.match(rate.headers.get('ratelimit')!, /r=0/);
  assert.equal((await getCharges(secondKey)).status, 200);
  const remaining = Number((await request('/api/v1/openapi.json')).headers.get('ratelimit-remaining'));
  assert(remaining > 0);
  for (let i = 0; i < remaining; i++) assert.equal((await request('/api/v1/openapi.json')).status, 200);
  const publicRate = await request('/api/v1/openapi.json');
  assert.equal(publicRate.status, 429);
  assert.match(publicRate.headers.get('ratelimit')!, /r=0/);
  const queries = t.mock.method(db, 'query');
  const rateLimitedInvalidCredential = await getCharges('sk_test_' + randomBytes(32).toString('base64url'));
  assert.equal(rateLimitedInvalidCredential.status, 429);
  assert.equal(queries.mock.callCount(), 0);
  queries.mock.restore();

  const sendInvite = (email: string) => request('/dashboard/v1/invites', 'POST', { email, role: 'viewer' }, merchant);
  const repeated = await Promise.all(Array.from({ length: 4 }, () => sendInvite('repeat@example.test')));
  assert.deepEqual(repeated.map(({ status }) => status).sort(), [201, 201, 201, 201]);
  for (let i = 0; i < 4; i++) assert.equal((await sendInvite(`invite-${i}@example.test`)).status, 201);
  assert.equal((await sendInvite('over-quota@example.test')).status, 429);
  assert.equal((await db.query("SELECT id FROM email_outbox WHERE id LIKE 'invite:%'")).rowCount, 9);
  const duplicateRecipient = await request('/dashboard/v1/invites', 'POST', { email: 'REPEAT@example.test', role: 'viewer' },
    { cookie: 'payment_session=' + await issueSession(db, inviter), 'x-merchant-id': inviter });
  assert.equal(duplicateRecipient.status, 201);
  assert.match((await duplicateRecipient.json()).url, /#invite=/);
  assert.equal((await db.query("SELECT id FROM email_outbox WHERE id LIKE 'invite:%'")).rowCount, 9);
});

test('legacy account identifiers still work for login but not signup', { skip: !connection }, async (t) => {
  const admin = openDatabase(connection!);
  const schema = 'legacy_login_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', [url.searchParams.get('options'), `-c search_path=${schema}`].filter(Boolean).join(' '));
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(db);
  const baseUrl = 'http://127.0.0.1';
  const encryptionKey = randomBytes(32);
  const server = createSaasServer({ db, providers: { sandbox: sandbox(baseUrl, encryptionKey) }, baseUrl, encryptionKey });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const legacy = { email: 'billing,team@example.test', password: 'sandbox-password-123' };
  await signup(db, legacy.email, legacy.password);
  const request = (action: string) => fetch(`${baseUrl}:${address.port}/dashboard/v1/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(legacy),
  });
  const login = await request('login');
  assert.equal(login.status, 200);
  assert(login.headers.get('set-cookie'));
  assert.equal((await request('signup')).status, 400);
  assert.equal(validateAccess(legacy.email, legacy.password, false).email, '');
});
