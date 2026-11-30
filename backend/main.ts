import { isIP } from 'node:net';
import { join } from 'node:path';

import { migrate, openDatabase } from './db.ts';
import { reconcileOne } from './charges.ts';
import { MercadoPago, sandbox } from './providers.ts';
import { reconcileRefundOne } from './refunds.ts';
import { createSaasServer } from './saas.ts';
import { billSubscriptionOne } from './subscriptions.ts';
import { deliverOne } from './webhooks.ts';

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
const providers = { sandbox: sandbox(baseUrl), mercado_pago: mercado };
const db = openDatabase(databaseUrl);
db.on('error', () => console.error('PostgreSQL idle connection failed'));
await migrate(db);
const server = createSaasServer({ db, providers, baseUrl, encryptionKey, mercado, mercadoSecret, dashboardDir: join(import.meta.dirname, 'public') });
server.listen(Number(port), host, () => {
  console.info(JSON.stringify({ event: 'listening', host, port: Number(port), mode: 'sandbox' }));
});

let stopping = false;
let working: Promise<unknown> | undefined;
const worker = setInterval(() => {
  if (working) return;
  working = Promise.allSettled([deliverOne(db, encryptionKey), reconcileOne(db, providers), reconcileRefundOne(db, providers),
    billSubscriptionOne(db, providers.sandbox)])
    .then((results) => {
      if (results.some(({ status }) => status === 'rejected')) console.error('Background database job failed');
    }).finally(() => { working = undefined; });
}, 1_000);

function stop(signal: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  console.info(JSON.stringify({ event: 'shutdown', signal }));
  clearInterval(worker);
  server.close((error) => {
    if (error) process.exitCode = 1;
    void Promise.resolve(working).then(() => db.end()).catch(() => { process.exitCode = 1; });
  });
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
