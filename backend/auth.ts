import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { TeamGrant } from './custom-team-roles.ts';
import { transaction } from './db.ts';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const token = (prefix = '') => prefix + randomBytes(32).toString('base64url');
export const apiScopes = ['read', 'charges:write', 'refunds:write', 'customers:write', 'billing:write', 'webhooks:read', 'payouts:write', 'disputes:write', 'recipients:write', 'catalog:write'] as const;
export type ApiScope = typeof apiScopes[number];

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function insertUser(db: PoolClient, email: string, password: string) {
  const salt = randomBytes(16).toString('hex');
  const hash = `${salt}:${(await derive(password, salt)).toString('hex')}`;
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id',
    [randomUUID(), email, hash],
  );
  return rows[0]?.id;
}

export function signup(db: Pool, email: string, password: string): Promise<string | undefined>;
export function signup<T>(db: Pool, email: string, password: string, issue: (client: PoolClient, user: string) => Promise<T>): Promise<T | undefined>;
export async function signup<T>(db: Pool, email: string, password: string,
  issue?: (client: PoolClient, user: string) => Promise<T>) {
  return transaction(db, async (client) => {
    const user = await insertUser(client, email, password) ?? await login(client, email, password);
    if (!user) return;
    const merchant = await client.query('INSERT INTO merchants (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [user, email]);
    if (!merchant.rowCount) return;
    await client.query("INSERT INTO merchant_members VALUES ($1, $1, 'owner')", [user]);
    return issue ? issue(client, user) : user;
  });
}

export async function login(db: Pool | PoolClient, email: string, password: string) {
  const { rows } = await db.query<{ id: string; password_hash: string }>(
    'SELECT id, password_hash FROM users WHERE email = $1', [email],
  );
  const [salt, hash] = (rows[0]?.password_hash ?? `${'0'.repeat(32)}:${'0'.repeat(128)}`).split(':');
  const matches = timingSafeEqual(await derive(password, salt), Buffer.from(hash, 'hex'));
  return matches ? rows[0]?.id : undefined;
}

export async function session(db: Pool | PoolClient, user: string, merchant?: string) {
  const value = token();
  await db.query(`INSERT INTO sessions (token_hash, user_id, merchant_id, expires_at)
    VALUES ($1, $2, COALESCE($3, (SELECT merchant_id FROM merchant_members WHERE user_id = $2 ORDER BY (merchant_id = $2) DESC, merchant_id LIMIT 1)),
      now() + interval '12 hours')`, [digest(value), user, merchant ?? null]);
  return value;
}

export type Role = 'owner' | 'admin' | 'viewer';

export async function authenticateSession(db: Pool, credential: string | undefined) {
  if (!credential || !/^[\w-]{43}$/.test(credential)) return;
  const { rows } = await db.query<{ user_id: string; email: string; merchant_id: string | null; role: Role | null;
    custom_role_id: string | null; permissions: TeamGrant[] }>(`
    SELECT u.id AS user_id, u.email, m.merchant_id, m.role, m.custom_role_id,
      COALESCE(r.permissions, '{}') AS permissions FROM sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN merchant_members m ON m.merchant_id = s.merchant_id AND m.user_id = s.user_id
    LEFT JOIN custom_team_roles r ON r.merchant_id = m.merchant_id AND r.id = m.custom_role_id
    WHERE s.token_hash = $1 AND s.expires_at > now()`, [digest(credential)]);
  return rows[0];
}

export async function authenticateKey(db: Pool, credential: string | undefined, ip: string | null) {
  if (!credential || !/^sk_test_[\w-]{43}$/.test(credential)) return;
  const { rows } = await db.query<{ merchant_id: string; id: string; scopes: ApiScope[] | null; network_allowed: boolean }>(`
    SELECT merchant_id, id, scopes, cardinality(ip_allowlist) = 0
      OR COALESCE($2::inet <<= ANY(ip_allowlist), false) AS network_allowed
    FROM api_keys WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
  [digest(credential), ip]);
  return rows[0];
}

export async function createApiKey(db: PoolClient, merchant: string, name: string, scopes: ApiScope[] | null, expiresAt: Date | null, networks: string[]) {
  const key = token('sk_test_');
  const { rows } = await db.query(
    `INSERT INTO api_keys (id, merchant_id, name, prefix, token_hash, scopes, expires_at, ip_allowlist) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, name, prefix, created_at, scopes, expires_at, ip_allowlist::text[]`,
    [randomUUID(), merchant, name, key.slice(0, 16), digest(key), scopes, expiresAt, networks],
  );
  return { ...rows[0], key };
}
