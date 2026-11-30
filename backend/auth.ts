import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const token = (prefix = '') => prefix + randomBytes(32).toString('base64url');

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function signup(db: Pool, email: string, password: string) {
  const salt = randomBytes(16).toString('hex');
  const hash = `${salt}:${(await derive(password, salt)).toString('hex')}`;
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO merchants (id, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id',
    [randomUUID(), email, hash],
  );
  return rows[0]?.id;
}

export async function login(db: Pool, email: string, password: string) {
  const { rows } = await db.query<{ id: string; password_hash: string }>(
    'SELECT id, password_hash FROM merchants WHERE email = $1', [email],
  );
  const [salt, hash] = (rows[0]?.password_hash ?? `${'0'.repeat(32)}:${'0'.repeat(128)}`).split(':');
  const matches = timingSafeEqual(await derive(password, salt), Buffer.from(hash, 'hex'));
  return matches ? rows[0]?.id : undefined;
}

export async function session(db: Pool, merchant: string) {
  const value = token();
  await db.query("INSERT INTO sessions VALUES ($1, $2, now() + interval '12 hours')", [digest(value), merchant]);
  return value;
}

export async function authenticate(db: Pool, credential: string | undefined, mode: 'api' | 'session') {
  if (!credential || !(mode === 'api' ? /^sk_test_[\w-]{43}$/ : /^[\w-]{43}$/).test(credential)) return;
  const sql = mode === 'api'
    ? 'SELECT merchant_id FROM api_keys WHERE token_hash = $1 AND revoked_at IS NULL'
    : 'SELECT merchant_id FROM sessions WHERE token_hash = $1 AND expires_at > now()';
  const { rows } = await db.query<{ merchant_id: string }>(sql, [digest(credential)]);
  return rows[0]?.merchant_id;
}

export async function createApiKey(db: Pool, merchant: string, name: string) {
  const key = token('sk_test_');
  const { rows } = await db.query(
    'INSERT INTO api_keys (id, merchant_id, name, prefix, token_hash) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, prefix, created_at',
    [randomUUID(), merchant, name, key.slice(0, 16), digest(key)],
  );
  return { ...rows[0], key };
}
