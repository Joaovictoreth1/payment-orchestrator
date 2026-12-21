import { isIP } from 'node:net';
import { join } from 'node:path';

import { migrate, openDatabase } from './db.ts';
import { expireBoletoOne, reconcileOne } from './charges.ts';
import { sendMailOne, smtp } from './email.ts';
import { configureSandboxLedger, runScheduledPayout, scheduledPayoutMerchants } from './ledger.ts';
import { createMetrics } from './metrics.ts';
import { MercadoPago, sandbox } from './providers.ts';
import { reconcileRefundOne } from './refunds.ts';
import { configureReceiptLimits, pruneReceiptQuota } from './receipts.ts';
import { queueScheduledReport } from './reports.ts';
import { createSaasServer } from './saas.ts';
import { billSubscriptionOne, retrySubscriptionOne } from './subscriptions.ts';
import { parseTrustProxy } from './trusted-proxy.ts';
import { pruneRateLimitWindows } from './rate-limit.ts';
import { deliverOne } from './webhooks.ts';
import { runWorkerRoutines, startWorker } from './worker.ts';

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
await configureReceiptLimits(db, process.env.SANDBOX_RECEIPTS_PER_ACCOUNT, process.env.SANDBOX_RECEIPTS_PER_RECIPIENT);
if (!mail) log({ event: 'email_queued_only' });
const server = createSaasServer({ db, providers, baseUrl, encryptionKey, mercado, mercadoSecret, log, metrics, metricsToken, trustProxy, rateLimitStore,
  dashboardDir: join(import.meta.dirname, 'public') });
server.listen(Number(port), host, () => {
  console.info(JSON.stringify({ event: 'listening', host, port: Number(port), mode: 'sandbox' }));
});

let stopping = false;
let lastPayoutSweep = 0;
let lastRateLimitSweep = 0;
let lastReceiptSweep = 0;
async function sweepReceiptQuota() {
  if (Date.now() - lastReceiptSweep < 60_000) return;
  lastReceiptSweep = Date.now();
  await pruneReceiptQuota(db);
}
async function sweepRateLimits() {
  if (rateLimitStore !== 'postgres' || Date.now() - lastRateLimitSweep < 60_000) return;
  lastRateLimitSweep = Date.now();
  await pruneRateLimitWindows(db);
}
async function sweepPayouts() {
  if (!payoutMerchants.length || Date.now() - lastPayoutSweep < 60_000) return;
  lastPayoutSweep = Date.now();
  let failed = false;
  for (const merchant of payoutMerchants) {
    try { await runScheduledPayout(db, merchant); }
    catch { failed = true; }
  }
  if (failed) throw new Error('Scheduled payout sweep failed');
}
const stopWorker = startWorker(async () => {
  if (await runWorkerRoutines({
    charge_reconciliation: () => reconcileOne(db, providers, encryptionKey, baseUrl),
    refund_reconciliation: () => reconcileRefundOne(db, providers),
    subscription_billing: () => billSubscriptionOne(db, baseUrl, encryptionKey),
    subscription_retry: () => retrySubscriptionOne(db, baseUrl, encryptionKey),
    scheduled_payout: sweepPayouts,
    boleto_expiration: () => expireBoletoOne(db, encryptionKey, baseUrl),
    rate_limit_cleanup: sweepRateLimits,
    receipt_quota_cleanup: sweepReceiptQuota,
    scheduled_report: () => queueScheduledReport(db, encryptionKey),
  }, log)) metrics.tick();
}, async () => {
  await runWorkerRoutines({
    email_delivery: async () => {
      const result = await sendMailOne(db, encryptionKey, mail);
      if (result === 'retry') log({ event: 'email_retry_scheduled' });
      if (result === 'failed') log({ event: 'email_delivery_failed' });
    },
  }, log);
}, async () => {
  await runWorkerRoutines({ webhook_delivery: () => deliverOne(db, encryptionKey) }, log);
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
