import type { Pool, PoolClient } from 'pg';
import nodemailer from 'nodemailer';
import { digest } from './auth.ts';
import { decrypt, encrypt } from './secrets.ts';

type Message = { to: string; subject: string; text: string };
export type MailSender = (message: Message & { messageId: string }) => Promise<unknown>;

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
    host: config.hostname.replace(/^\[(.*)\]$/, '$1'),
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
  const { rows: [job] } = await db.query<{ id: string; attempts: number; message_ciphertext: string }>(`
    WITH due AS (
      SELECT id FROM email_outbox WHERE sent_at IS NULL AND attempts < 8
      AND (sending_at IS NULL OR sending_at <= now() - interval '2 minutes')
      AND next_attempt_at <= now() AND (expires_at IS NULL OR expires_at > now())
      ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE email_outbox e SET attempts = e.attempts + 1, sending_at = now(),
      next_attempt_at = now() + interval '2 minutes' + power(2, e.attempts) * interval '15 seconds'
      FROM due WHERE e.id = due.id RETURNING e.id, e.attempts, e.message_ciphertext`);
  if (!job) return;
  try {
    const message: Message = JSON.parse(decrypt(job.message_ciphertext, key, 'email:' + job.id));
    await send({ ...message, messageId: `<${digest(job.id)}@orquestrador.invalid>` });
  } catch (failure) {
    const code = failure && typeof failure === 'object' && 'responseCode' in failure ? failure.responseCode : undefined;
    const terminal = job.attempts >= 8 || (typeof code === 'number' && code >= 500 && code < 600);
    const result = await db.query(`UPDATE email_outbox SET sending_at = NULL,
      next_attempt_at = CASE WHEN $4 THEN 'infinity'::timestamptz ELSE now() + $3 * interval '1 second' END
      WHERE id = $1 AND attempts = $2 AND sending_at IS NOT NULL`,
    [job.id, job.attempts, 15 * 2 ** (job.attempts - 1), terminal]);
    if (result.rowCount) return terminal ? 'failed' : 'retry';
    return;
  }
  const result = await db.query(`UPDATE email_outbox SET sent_at = now(), sending_at = NULL, message_ciphertext = ''
    WHERE id = $1 AND attempts = $2 AND sending_at IS NOT NULL`, [job.id, job.attempts]);
  if (result.rowCount) return 'sent';
}
