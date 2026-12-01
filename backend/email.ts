import type { Pool, PoolClient } from 'pg';
import nodemailer from 'nodemailer';
import { transaction } from './db.ts';
import { decrypt, encrypt } from './secrets.ts';

type Message = { to: string; subject: string; text: string };
export type MailSender = (message: Message) => Promise<unknown>;

const atom = /^[\p{L}\p{N}\p{M}!#$%&'*+/=?^_`{|}~-]+$/u;
const domainLabel = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?$/u;

export function isMailbox(value: string) {
  if (value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  const labels = domain?.split('.') ?? [];
  return extra === undefined && labels.length > 1 && labels.every((label) => domainLabel.test(label))
    && local.split('.').every((part) => atom.test(part));
}

export function smtp(url: string | undefined, from: string | undefined): MailSender | undefined {
  if (!url && !from) return;
  if (!url || !from || !/^smtps?:\/\//.test(url)) throw new Error('Configure SMTP_URL and SMTP_FROM together.');
  const config = new URL(url);
  const secure = config.protocol === 'smtps:';
  const transport = nodemailer.createTransport({
    host: config.hostname,
    port: Number(config.port || (secure ? 465 : 587)),
    secure,
    requireTLS: !secure && config.hostname !== 'mailpit',
    auth: config.username ? { user: decodeURIComponent(config.username), pass: decodeURIComponent(config.password) } : undefined,
    connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 10_000,
  });
  return async (message) => {
    if (!isMailbox(message.to)) throw new Error('Invalid email recipient');
    return transport.sendMail({ from, ...message, to: { name: '', address: message.to } });
  };
}

export async function queueMail(client: PoolClient, key: Buffer, merchant: string, id: string, message: Message, expires?: Date) {
  await client.query(`INSERT INTO email_outbox (id, merchant_id, message_ciphertext, expires_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (id) DO NOTHING`, [id, merchant, encrypt(JSON.stringify(message), key, 'email:' + id), expires ?? null]);
}

export async function sendMailOne(db: Pool, key: Buffer, send?: MailSender) {
  if (!send) return;
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ id: string; attempts: number; message_ciphertext: string }>(`
      SELECT id, attempts, message_ciphertext FROM email_outbox WHERE sent_at IS NULL AND attempts < 8
      AND next_attempt_at <= now() AND (expires_at IS NULL OR expires_at > now())
      ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!job) return;
    try {
      await send(JSON.parse(decrypt(job.message_ciphertext, key, 'email:' + job.id)) as Message);
    } catch {
      await client.query("UPDATE email_outbox SET attempts = attempts + 1, next_attempt_at = now() + $2 * interval '1 second' WHERE id = $1",
        [job.id, 15 * 2 ** job.attempts]);
      return 'retry';
    }
    await client.query("UPDATE email_outbox SET attempts = attempts + 1, sent_at = now(), message_ciphertext = '' WHERE id = $1", [job.id]);
    return 'sent';
  });
}
