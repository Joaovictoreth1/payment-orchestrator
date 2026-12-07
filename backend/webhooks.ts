import { createHmac, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { Pool, PoolClient } from 'pg';
import { token } from './auth.ts';
import { recordEvent } from './charge-events.ts';
import { transaction } from './db.ts';
import { notifyMembers } from './notifications.ts';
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

export const eventTypePattern = '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$';
export const webhookFailureLimit = { minimum: 1, maximum: 100, default: 10 };
export const webhookEndpointFields = 'id, url, created_at, disabled_at, event_types, previous_secret_until, failure_limit, consecutive_failures, auto_disabled';
const eventType = new RegExp(eventTypePattern);

export function validEventTypes(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 50 && new Set(value).size === value.length
    && value.every((item) => typeof item === 'string' && item.length <= 80 && eventType.test(item));
}

export async function registerEndpoint(db: PoolClient, merchant: string, url: URL, key: Buffer, types: string[]) {
  const secret = token('whsec_');
  const { rows } = await db.query(
    `INSERT INTO webhook_endpoints (id, merchant_id, url, secret_ciphertext, event_types)
      VALUES ($1, $2, $3, $4, $5) RETURNING ${webhookEndpointFields}`,
    [randomUUID(), merchant, url.href, encrypt(secret, key), types],
  );
  return { ...rows[0], secret };
}

export async function updateEndpointFilters(client: PoolClient, merchant: string, id: string, types: string[], actor: Actor) {
  const { rows: [endpoint] } = await client.query(`UPDATE webhook_endpoints SET event_types = $3
    WHERE merchant_id = $1 AND id = $2 AND disabled_at IS NULL
    RETURNING ${webhookEndpointFields}`, [merchant, id, types]);
  if (endpoint) await audit(client, merchant, actor, 'webhook.filters_updated', id);
  return endpoint;
}

export async function configureFailureLimit(client: PoolClient, merchant: string, id: string, limit: number, actor: Actor) {
  const { rows: [endpoint] } = await client.query(`UPDATE webhook_endpoints SET failure_limit = $3
    WHERE merchant_id = $1 AND id = $2 AND (disabled_at IS NULL OR auto_disabled)
    RETURNING ${webhookEndpointFields}`, [merchant, id, limit]);
  if (endpoint) await audit(client, merchant, actor, 'webhook.failure_limit_updated', id);
  return endpoint;
}

export async function enableEndpoint(client: PoolClient, merchant: string, id: string, actor: Actor) {
  const { rows: [endpoint] } = await client.query(`UPDATE webhook_endpoints
    SET disabled_at = NULL, auto_disabled = false, consecutive_failures = 0
    WHERE merchant_id = $1 AND id = $2 AND auto_disabled RETURNING ${webhookEndpointFields}`, [merchant, id]);
  if (endpoint) await audit(client, merchant, actor, 'webhook.re_enabled', id);
  return endpoint;
}

export async function rotateEndpointSecret(client: PoolClient, merchant: string, id: string, seconds: number, key: Buffer, actor: Actor) {
  const { rows: [endpoint] } = await client.query<{ overlapping: boolean }>(`
    SELECT COALESCE(previous_secret_until > clock_timestamp(), false) AS overlapping
    FROM webhook_endpoints WHERE merchant_id = $1 AND id = $2 AND disabled_at IS NULL FOR UPDATE`, [merchant, id]);
  if (!endpoint) return { error: 'missing' as const };
  if (endpoint.overlapping) return { error: 'overlap' as const };
  const secret = token('whsec_');
  const { rows: [rotated] } = await client.query(`
    UPDATE webhook_endpoints SET previous_secret_ciphertext = secret_ciphertext,
      previous_secret_until = clock_timestamp() + $3 * interval '1 second', secret_ciphertext = $4
    WHERE merchant_id = $1 AND id = $2 RETURNING id, previous_secret_until`, [merchant, id, seconds, encrypt(secret, key)]);
  await audit(client, merchant, actor, 'webhook.secret_rotated', id);
  return { item: { ...rotated, secret } };
}

export async function queueEvent<T extends { id: string }>(client: PoolClient, merchant: string, type: string, data: T, chargeId: string | null = data.id) {
  const id = randomUUID();
  const payload = JSON.stringify({ id, type, created_at: new Date().toISOString(), data });
  await client.query(`
    INSERT INTO webhook_deliveries (id, endpoint_id, payload, charge_id)
    SELECT gen_random_uuid(), id, $2, $3 FROM webhook_endpoints
    WHERE merchant_id = $1 AND disabled_at IS NULL AND (cardinality(event_types) = 0 OR $4 = ANY(event_types))`,
  [merchant, payload, chargeId, type]);
  await notifyMembers(client, merchant, id, type, data.id);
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

export async function sendDelivery(target: string, body: string, signature: string, previousSignature?: string): Promise<number> {
  return (await postDelivery(target, body, signature, previousSignature, false)).status;
}

function postSample(target: string, body: string, signature: string, previousSignature?: string) {
  return postDelivery(target, body, signature, previousSignature, true);
}

async function postDelivery(target: string, body: string, signature: string, previousSignature: string | undefined,
  sample: boolean): Promise<{ status: number; body: string; truncated: boolean }> {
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
        ...(sample ? { 'X-Payment-Test': 'true' } : {}),
        ...(previousSignature ? { 'X-Payment-Previous-Signature': previousSignature } : {}),
      },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (!sample) {
        resolve({ status, body: '', truncated: false });
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('data', (chunk: Buffer) => {
        const remaining = 2048 - length;
        chunks.push(chunk.subarray(0, remaining));
        length += Math.min(remaining, chunk.length);
        if (chunk.length > remaining) {
          resolve({ status, body: Buffer.concat(chunks).toString('utf8').replaceAll('\0', '\uFFFD'), truncated: true });
          res.destroy();
        }
      });
      res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8').replaceAll('\0', '\uFFFD'), truncated: false }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

type SampleResult = { id: string; status: number | null; body: string; truncated: boolean };

export async function testEndpoint(db: Pool, merchant: string, endpoint: string, event: string, requestKey: string,
  actor: Actor, key: Buffer, authorize: (client: PoolClient) => Promise<void>, send = postSample) {
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['webhook-test:' + merchant]);
    const { rows: [target] } = await client.query<{
      url: string; secret_ciphertext: string; previous_secret_ciphertext: string | null;
    }>(`SELECT url, secret_ciphertext,
      CASE WHEN previous_secret_until > clock_timestamp() THEN previous_secret_ciphertext END AS previous_secret_ciphertext
      FROM webhook_endpoints WHERE merchant_id = $1 AND id = $2 AND disabled_at IS NULL FOR SHARE`, [merchant, endpoint]);
    if (!target) return { error: 'missing' as const };
    const { rows: [prior] } = await client.query<{ endpoint_id: string; event_type: string; result: SampleResult }>(`
      SELECT endpoint_id, event_type, result FROM webhook_test_requests
      WHERE merchant_id = $1 AND request_key = $2`, [merchant, requestKey]);
    if (prior) return prior.endpoint_id === endpoint && prior.event_type === event
      ? { item: prior.result } : { error: 'conflict' as const };
    const { rows: [recent] } = await client.query(`SELECT count(*)::int AS count FROM webhook_test_requests
      WHERE merchant_id = $1 AND created_at > clock_timestamp() - interval '1 minute'`, [merchant]);
    if (recent.count >= 5) return { error: 'rate' as const };
    const stamp = Date.now();
    const timestamp = Math.floor(stamp / 1000);
    const id = randomUUID();
    const payload = JSON.stringify({ id, type: event, created_at: new Date(stamp).toISOString(), test: true,
      data: { id: randomUUID(), sandbox: true } });
    const signature = signDelivery(decrypt(target.secret_ciphertext, key), timestamp, payload);
    const previous = target.previous_secret_ciphertext
      ? signDelivery(decrypt(target.previous_secret_ciphertext, key), timestamp, payload) : undefined;
    const result = await send(target.url, payload, signature, previous).then(
      ({ status, body, truncated }) => ({ id, status, body, truncated }),
      () => ({ id, status: null, body: '', truncated: false }),
    );
    await client.query(`INSERT INTO webhook_test_requests (merchant_id, request_key, endpoint_id, event_type, result)
      VALUES ($1, $2, $3, $4, $5)`, [merchant, requestKey, endpoint, event, result]);
    await audit(client, merchant, actor, 'webhook.test_sent', endpoint);
    return { item: result };
  });
}

export async function deliverOne(db: Pool, key: Buffer, send = sendDelivery) {
  return await transaction(db, async (client) => {
    const { rows } = await client.query<{
      id: string; url: string; secret_ciphertext: string; payload: string; attempts: number; charge_id: string | null; merchant_id: string;
      endpoint_id: string; previous_secret_ciphertext: string | null;
    }>(`
      SELECT d.id, e.id AS endpoint_id, e.url, e.secret_ciphertext, d.payload, d.attempts, d.charge_id, e.merchant_id,
        CASE WHEN e.previous_secret_until > clock_timestamp() THEN e.previous_secret_ciphertext END AS previous_secret_ciphertext
      FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE e.disabled_at IS NULL AND d.delivered_at IS NULL AND d.attempts < 6 AND d.next_attempt_at <= now()
      ORDER BY d.next_attempt_at, d.id LIMIT 1 FOR NO KEY UPDATE OF e SKIP LOCKED FOR UPDATE OF d SKIP LOCKED`);
    const job = rows[0];
    if (!job) return false;
    let status: number | null = null;
    let error: string | null = null;
    try {
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = signDelivery(decrypt(job.secret_ciphertext, key), timestamp, job.payload);
      const previous = job.previous_secret_ciphertext
        ? signDelivery(decrypt(job.previous_secret_ciphertext, key), timestamp, job.payload) : undefined;
      status = await send(job.url, job.payload, signature, previous);
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch {
      error = 'Connection, DNS, or TLS failure';
    }
    await client.query(`
      UPDATE webhook_deliveries SET attempts = attempts + 1, last_error = $2, last_status = $3,
      delivered_at = CASE WHEN $2::text IS NULL THEN now() END,
      next_attempt_at = now() + $4 * interval '1 second' WHERE id = $1`,
    [job.id, error, status, 2 ** job.attempts * 15]);
    const { rows: [endpoint] } = await client.query<{ auto_disabled: boolean }>(`
      UPDATE webhook_endpoints SET
        consecutive_failures = CASE WHEN $3 THEN consecutive_failures + 1 ELSE 0 END,
        auto_disabled = $3 AND consecutive_failures + 1 >= failure_limit,
        disabled_at = CASE WHEN $3 AND consecutive_failures + 1 >= failure_limit THEN clock_timestamp() END
      WHERE merchant_id = $1 AND id = $2 AND ($3 OR consecutive_failures > 0) RETURNING auto_disabled`,
    [job.merchant_id, job.endpoint_id, error !== null]);
    if (endpoint?.auto_disabled) {
      await audit(client, job.merchant_id, { kind: 'system', id: job.merchant_id, ip: null }, 'webhook.auto_disabled', job.endpoint_id);
      await notifyMembers(client, job.merchant_id, randomUUID(), 'webhook.auto_disabled', job.endpoint_id);
    }
    if (job.charge_id) await recordEvent(client, job.merchant_id, job.charge_id, error ? 'webhook_failed' : 'webhook_delivered',
      { delivery_id: job.id, attempt: job.attempts + 1, http_status: status });
    return true;
  });
}
