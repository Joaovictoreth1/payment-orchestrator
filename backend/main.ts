import { isIP } from 'node:net';
import { join } from 'node:path';

import { migrate, openDatabase } from './db.ts';
import { expireBoletoOne, expireCatalogCheckoutOne, reconcileOne } from './charges.ts';
import { runCsvExport } from './csv-exports.ts';
import { sendMailOne, smtp } from './email.ts';
import { queueOverdueInvoice } from './invoices.ts';
import { configureSandboxLedger, runConfiguredPayout, runScheduledPayout, scheduledPayoutMerchants } from './ledger.ts';
import { createMetrics } from './metrics.ts';
import { MercadoPago, sandbox } from './providers.ts';
import { reconcileRefundOne } from './refunds.ts';
import { queueScheduledReport } from './reports.ts';
import { createSaasServer } from './saas.ts';
import { billSubscriptionOne, resumeSubscriptionOne, retrySubscriptionOne } from './subscriptions.ts';
import { queueTrialReminder } from './subscription-trials.ts';
import { parseTrustProxy } from './trusted-proxy.ts';
import { pruneRateLimitWindows } from './rate-limit.ts';
import { deliverOne } from './webhooks.ts';
import { startWorker } from './worker.ts';

const host = process.env.HOST ?? '127.0.0.1';
const port = process.env.PORT ?? '3000';
if (!isIP(host) && host !== 'localhost') throw new Error('HOST must be an IP address or localhost.');
if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

const databaseUrl = process.env.DATABASE_URL;
const rawKey = process.env.WEBHOOK_ENCRYPTION_KEY ?? '';
if (!databaseUrl || !/^[a-fA-F0-9]{64}$/.test(rawKey)) {
  throw new Error('Set DATABASE_URL and a WEBHOOK_ENCRYPTION_KEY containing 32 random bytes in hex.');
}
const encryptionKey = Buffer.from(rawKey, 'hex');
const publicUrl = new URL(process.env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${port}`);
if (!['https:', 'http:'].includes(publicUrl.protocol) || publicUrl.pathname !== '/' || publicUrl.search
  || publicUrl.hash || publicUrl.username || publicUrl.password
  || (publicUrl.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(publicUrl.hostname))) {
  throw new Error('PUBLIC_BASE_URL must be an HTTPS origin or a localhost HTTP origin.');
}
const baseUrl = publicUrl.origin;
const accessToken = process.env.MERCADO_PAGO_ACCESS_TOKEN;
const mercadoSecret = process.env.MERCADO_PAGO_WEBHOOK_SECRET;
if ((accessToken || mercadoSecret) && (!accessToken?.startsWith('TEST-') || !mercadoSecret || publicUrl.protocol !== 'https:')) {
  throw new Error('Mercado Pago requires a TEST- access token, webhook secret, and HTTPS PUBLIC_BASE_URL.');
}
const mercado = accessToken ? new MercadoPago(accessToken, baseUrl) : undefined;
const providers = { sandbox: sandbox(baseUrl, encryptionKey), mercado_pago: mercado };
const mail = smtp(process.env.SMTP_URL, process.env.SMTP_FROM);
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
const rateLimitStore = process.env.RATE_LIMIT_STORE ?? 'memory';
if (rateLimitStore !== 'memory' && rateLimitStore !== 'postgres') throw new Error('RATE_LIMIT_STORE must be memory or postgres.');
const payoutMerchants = scheduledPayoutMerchants(process.env.SANDBOX_DAILY_PAYOUT_MERCHANTS);
const metrics = createMetrics();
const metricsToken = process.env.METRICS_TOKEN || undefined;
if (metricsToken && !/^[\w.-]{32,}$/.test(metricsToken)) throw new Error('METRICS_TOKEN must contain at least 32 token characters.');
const log = (entry: Record<string, unknown>) => console.info(JSON.stringify(entry));
const db = openDatabase(databaseUrl);
db.on('error', () => log({ event: 'database_idle_error' }));
await migrate(db);
await configureSandboxLedger(db, process.env.SANDBOX_FEE_BPS, process.env.SANDBOX_SETTLEMENT_SECONDS);
if (!mail) log({ event: 'email_queued_only' });
const server = createSaasServer({ db, providers, baseUrl, encryptionKey, mercado, mercadoSecret, log, metrics, metricsToken, trustProxy, rateLimitStore,
  dashboardDir: join(import.meta.dirname, 'public') });
server.listen(Number(port), host, () => {
  console.info(JSON.stringify({ event: 'listening', host, port: Number(port), mode: 'sandbox' }));
});

let stopping = false;
let lastPayoutSweep = 0;
let lastRateLimitSweep = 0;
let lastRequestLogSweep = 0;
async function sweepApiRequestLogs() {
  if (Date.now() - lastRequestLogSweep < 60_000) return;
  lastRequestLogSweep = Date.now();
  await db.query(`DELETE FROM api_request_logs WHERE id IN (
    SELECT id FROM api_request_logs WHERE created_at < now() - interval '30 days' ORDER BY created_at LIMIT 10000
  )`);
}
async function sweepRateLimits() {
  if (rateLimitStore !== 'postgres' || Date.now() - lastRateLimitSweep < 60_000) return;
  lastRateLimitSweep = Date.now();
  await pruneRateLimitWindows(db);
}
async function sweepPayouts() {
  if (!payoutMerchants.length || Date.now() - lastPayoutSweep < 60_000) return;
  lastPayoutSweep = Date.now();
  for (const merchant of payoutMerchants) {
    try { await runScheduledPayout(db, merchant); }
    catch { log({ event: 'payout_worker_error' }); }
  }
}
const stopWorker = startWorker(async () => {
  const results = await Promise.allSettled([deliverOne(db, encryptionKey), reconcileOne(db, providers, encryptionKey, baseUrl), reconcileRefundOne(db, providers),
    billSubscriptionOne(db, baseUrl, encryptionKey), resumeSubscriptionOne(db), retrySubscriptionOne(db, baseUrl, encryptionKey),
    sweepPayouts(), runConfiguredPayout(db), expireBoletoOne(db, encryptionKey, baseUrl), sweepRateLimits(), queueScheduledReport(db, encryptionKey),
    sweepApiRequestLogs(), runCsvExport(db), expireCatalogCheckoutOne(db, encryptionKey, baseUrl),
    mail && queueOverdueInvoice(db, baseUrl, encryptionKey), mail && queueTrialReminder(db, encryptionKey)]);
  if (results.some(({ status }) => status === 'rejected')) log({ event: 'worker_error' });
  else metrics.tick();
}, async () => {
  try {
    const result = await sendMailOne(db, encryptionKey, mail);
    if (result === 'retry') log({ event: 'email_retry_scheduled' });
    if (result === 'held') log({ event: 'email_held_for_review' });
  } catch {
    log({ event: 'email_worker_error' });
  }
});

function stop(signal: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  console.info(JSON.stringify({ event: 'shutdown', signal }));
  const drained = stopWorker();
  server.close((error) => {
    if (error) process.exitCode = 1;
    void drained.then(() => db.end()).catch(() => { process.exitCode = 1; });
  });
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
