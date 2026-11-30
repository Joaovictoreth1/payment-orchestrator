import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { Pool, PoolClient } from 'pg';
import { token } from './auth.ts';
import { transaction } from './db.ts';

export function endpointUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
    || isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.')) {
    throw new Error('Use an HTTPS public hostname without credentials, port, or fragment');
  }
  return url;
}

function encrypt(secret: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

function decrypt(value: string, key: Buffer) {
  const data = Buffer.from(value, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
}

export async function registerEndpoint(db: Pool, merchant: string, url: URL, key: Buffer) {
  const secret = token('whsec_');
  const { rows } = await db.query(
    'INSERT INTO webhook_endpoints (id, merchant_id, url, secret_ciphertext) VALUES ($1, $2, $3, $4) RETURNING id, url, created_at',
    [randomUUID(), merchant, url.href, encrypt(secret, key)],
  );
  return { ...rows[0], secret };
}

export async function queueEvent(client: PoolClient, merchant: string, type: string, data: object) {
  const payload = JSON.stringify({ id: randomUUID(), type, created_at: new Date().toISOString(), data });
  await client.query(`
    INSERT INTO webhook_deliveries (id, endpoint_id, payload)
    SELECT gen_random_uuid(), id, $2 FROM webhook_endpoints
    WHERE merchant_id = $1 AND disabled_at IS NULL`, [merchant, payload]);
}

export function signDelivery(secret: string, timestamp: number, payload: string) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')}`;
}

export async function sendDelivery(target: string, body: string, signature: string): Promise<number> {
  const url = endpointUrl(target);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([
    lookup(url.hostname, { all: true }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DNS timeout')), 2_000);
    }),
  ]).finally(() => clearTimeout(timer));
  if (!addresses.length || addresses.some(({ address }) => {
    const parsed = ipaddr.process(address);
    return parsed.range() !== 'unicast' || (parsed instanceof ipaddr.IPv6
      && !parsed.match(ipaddr.IPv6.parse('2000::'), 3));
  })) throw new Error('Non-public DNS answer');

  return new Promise((resolve, reject) => {
    const req = request({
      hostname: addresses[0].address, servername: url.hostname, port: 443,
      path: url.pathname + url.search, method: 'POST', agent: false,
      signal: AbortSignal.timeout(5_000),
      headers: {
        Host: url.hostname, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body), 'X-Payment-Signature': signature,
      },
    }, (res) => {
      resolve(res.statusCode ?? 0);
      res.destroy();
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function deliverOne(db: Pool, key: Buffer, send = sendDelivery) {
  return await transaction(db, async (client) => {
    const { rows } = await client.query<{
      id: string; url: string; secret_ciphertext: string; payload: string; attempts: number;
    }>(`
      SELECT d.id, e.url, e.secret_ciphertext, d.payload, d.attempts
      FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE e.disabled_at IS NULL AND d.delivered_at IS NULL AND d.attempts < 6 AND d.next_attempt_at <= now()
      ORDER BY d.next_attempt_at, d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`);
    const job = rows[0];
    if (!job) return false;
    let status: number | null = null;
    let error: string | null = null;
    try {
      const signature = signDelivery(decrypt(job.secret_ciphertext, key), Math.floor(Date.now() / 1000), job.payload);
      status = await send(job.url, job.payload, signature);
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch {
      error = 'Connection, DNS, or TLS failure';
    }
    await client.query(`
      UPDATE webhook_deliveries SET attempts = attempts + 1, last_error = $2, last_status = $3,
      delivered_at = CASE WHEN $2::text IS NULL THEN now() END,
      next_attempt_at = now() + $4 * interval '1 second' WHERE id = $1`,
    [job.id, error, status, 2 ** job.attempts * 15]);
    return true;
  });
}
