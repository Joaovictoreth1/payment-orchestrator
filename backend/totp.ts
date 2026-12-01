import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { decrypt, encrypt } from './secrets.ts';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const hash = (code: string) => createHash('sha256').update(code).digest('hex');
const context = (user: string) => 'totp:' + user;

function base32(bytes: Buffer) {
  const bits = [...bytes].map((value) => value.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{1,5}/g)!.map((chunk) => alphabet[parseInt(chunk.padEnd(5, '0'), 2)]).join('');
}

export function totp(secret: string, step: number, digits = 6) {
  const bits = [...secret].map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((chunk) => parseInt(chunk, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  const value = mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fff_ffff;
  return String(value % 10 ** digits).padStart(digits, '0');
}

function stepFor(secret: string, code: string, lastStep: string | null) {
  if (!/^\d{6}$/.test(code)) return;
  const step = Math.floor(Date.now() / 30_000);
  return [step, step - 1, step + 1].find((candidate) => (lastStep === null || candidate > Number(lastStep))
    && timingSafeEqual(Buffer.from(totp(secret, candidate)), Buffer.from(code)));
}

async function locked(client: PoolClient, user: string) {
  await client.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [user]);
  return (await client.query<{ secret_ciphertext: string; confirmed: boolean; last_step: string | null; backups: string[] }>(
    'SELECT secret_ciphertext, confirmed, last_step, backups FROM user_totp WHERE user_id = $1', [user])).rows[0];
}

export async function startTotp(client: PoolClient, user: string, email: string, key: Buffer) {
  if ((await locked(client, user))?.confirmed) return;
  const secret = base32(randomBytes(20));
  await client.query(`INSERT INTO user_totp (user_id, secret_ciphertext) VALUES ($1, $2)
    ON CONFLICT (user_id) DO UPDATE SET secret_ciphertext = EXCLUDED.secret_ciphertext`, [user, encrypt(secret, key, context(user))]);
  const query = new URLSearchParams({ secret, issuer: 'Orquestrador', algorithm: 'SHA1', digits: '6', period: '30' });
  return { secret, uri: `otpauth://totp/Orquestrador:${encodeURIComponent(email)}?${query}` };
}

export async function confirmTotp(client: PoolClient, user: string, code: string, key: Buffer, currentSession: string) {
  const row = await locked(client, user);
  if (!row || row.confirmed) return;
  const step = stepFor(decrypt(row.secret_ciphertext, key, context(user)), code, null);
  if (step === undefined) return;
  const codes = Array.from({ length: 10 }, () => randomBytes(12).toString('hex'));
  await client.query('UPDATE user_totp SET confirmed = true, last_step = $2, backups = $3 WHERE user_id = $1',
    [user, step, codes.map(hash)]);
  await client.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [user, currentSession]);
  return codes;
}

export async function verifyTotp(client: PoolClient, user: string, code: string | undefined, key: Buffer, disabling = false) {
  const row = await locked(client, user);
  if (!row?.confirmed) return !disabling;
  if (!code) return false;
  const step = stepFor(decrypt(row.secret_ciphertext, key, context(user)), code, row.last_step);
  if (disabling) {
    if (step === undefined) return false;
    await client.query('DELETE FROM user_totp WHERE user_id = $1', [user]);
    return true;
  }
  if (step !== undefined) {
    await client.query('UPDATE user_totp SET last_step = $2 WHERE user_id = $1', [user, step]);
    return true;
  }
  if (!/^[0-9a-f]{24}$/.test(code) || !row.backups.includes(hash(code))) return false;
  await client.query('UPDATE user_totp SET backups = array_remove(backups, $2) WHERE user_id = $1', [user, hash(code)]);
  return true;
}
