import { createHmac, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { Pool, PoolClient } from 'pg';
import { token } from './auth.ts';
import { recordEvent } from './charge-events.ts';
import { transaction } from './db.ts';
import { encrypt, decrypt } from './secrets.ts';
import { audit, type Actor } from './teams.ts';

export function endpointUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
    || isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.')) {
    throw new Error('Use an HTTPS public hostname without credentials, port, or fragment');
  }
  return url;
}

export async function registerEndpoint(db: PoolClient, merchant: string, url: URL, key: Buffer) {
  const secret = token('whsec_');
  const { rows } = await db.query(
    'INSERT INTO webhook_endpoints (id, merchant_id, url, secret_ciphertext) VALUES ($1, $2, $3, $4) RETURNING id, url, created_at',
    [randomUUID(), merchant, url.href, encrypt(secret, key)],
  );
  return { ...rows[0], secret };
}

export async function queueEvent<T extends { id: string }>(client: PoolClient, merchant: string, type: string, data: T, chargeId: string | null = data.id) {
  const payload = JSON.stringify({ id: randomUUID(), type, created_at: new Date().toISOString(), data });
  await client.query(`
    INSERT INTO webhook_deliveries (id, endpoint_id, payload, charge_id)
    SELECT gen_random_uuid(), id, $2, $3 FROM webhook_endpoints
    WHERE merchant_id = $1 AND disabled_at IS NULL`, [merchant, payload, chargeId]);
}

export async function resendDelivery(db: Pool, merchant: string, id: string, actor: Actor) {
  return transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`webhook-replay:${merchant}`]);
    const { rows: [source] } = await client.query<{
      endpoint_id: string; payload: string; charge_id: string | null; disabled_at: Date | null;
    }>(`
      SELECT d.endpoint_id, d.payload, d.charge_id, e.disabled_at
      FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE d.id = $1 AND e.merchant_id = $2 FOR SHARE OF e`, [id, merchant]);
    if (!source) return { error: 'missing' as const };
    if (source.disabled_at) return { error: 'disabled' as const };
    const { rows: [pending] } = await client.query<{ id: string; replay_of: string }>(`
      SELECT id, replay_of FROM webhook_deliveries
      WHERE endpoint_id = $1 AND payload = $2 AND replay_of IS NOT NULL AND delivered_at IS NULL AND attempts < 6
      ORDER BY created_at DESC, id DESC LIMIT 1`, [source.endpoint_id, source.payload]);
    if (pending) return { job: pending, created: false };
    const { rows: [recent] } = await client.query<{ count: number }>(`
      SELECT count(*)::int AS count FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE e.merchant_id = $1 AND d.replay_of IS NOT NULL AND d.created_at > now() - interval '1 minute'`, [merchant]);
    if (recent.count >= 10) return { error: 'rate' as const };
    const { rows: [job] } = await client.query<{ id: string; replay_of: string }>(`
      INSERT INTO webhook_deliveries (id, endpoint_id, payload, charge_id, replay_of)
      VALUES ($1, $2, $3, $4, $5) RETURNING id, replay_of`, [randomUUID(), source.endpoint_id, source.payload, source.charge_id, id]);
    await audit(client, merchant, actor, 'webhook.resent', job.id);
    return { job, created: true };
  });
}

export function signDelivery(secret: string, timestamp: number, payload: string) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')}`;
}

export async function sendDelivery(target: string, body: string, signature: string, eventId: string): Promise<number> {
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
        'Idempotency-Key': eventId,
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
  const { rows: [job] } = await db.query<{
    id: string; url: string; secret_ciphertext: string; payload: string; attempts: number; charge_id: string | null; merchant_id: string;
  }>(`
    WITH due AS (
      SELECT d.id, e.url, e.secret_ciphertext, e.merchant_id
      FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE e.disabled_at IS NULL AND d.delivered_at IS NULL AND d.attempts < 6 AND d.next_attempt_at <= now()
        AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= now())
      ORDER BY d.next_attempt_at, d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
    ) UPDATE webhook_deliveries d SET attempts = d.attempts + 1,
      lease_expires_at = now() + interval '30 seconds',
      next_attempt_at = now() + interval '30 seconds' + power(2, d.attempts) * interval '15 seconds'
      FROM due WHERE d.id = due.id
      RETURNING d.id, due.url, due.secret_ciphertext, d.payload, d.attempts, d.charge_id, due.merchant_id`);
  if (!job) return false;
  let status: number | null = null;
  let error: string | null = null;
  try {
    const { id: eventId } = JSON.parse(job.payload) as { id: string };
    const signature = signDelivery(decrypt(job.secret_ciphertext, key), Math.floor(Date.now() / 1000), job.payload);
    status = await send(job.url, job.payload, signature, eventId);
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch {
    error = 'Connection, DNS, or TLS failure';
  }
  await transaction(db, async (client) => {
    const result = await client.query(`
      UPDATE webhook_deliveries SET lease_expires_at = NULL, last_error = $2, last_status = $3,
      delivered_at = CASE WHEN $2::text IS NULL THEN now() END,
      next_attempt_at = now() + $4 * interval '1 second'
      WHERE id = $1 AND attempts = $5 AND lease_expires_at IS NOT NULL`,
    [job.id, error, status, 15 * 2 ** (job.attempts - 1), job.attempts]);
    if (!result.rowCount) return;
    await client.query(`INSERT INTO operation_counts VALUES ('webhook_deliveries', $1, 1)
      ON CONFLICT (metric, outcome) DO UPDATE SET value = operation_counts.value + 1`, [error ? 'failed' : 'delivered']);
    if (job.charge_id) await recordEvent(client, job.merchant_id, job.charge_id, error ? 'webhook_failed' : 'webhook_delivered',
      { delivery_id: job.id, attempt: job.attempts, http_status: status });
  });
  return true;
}
