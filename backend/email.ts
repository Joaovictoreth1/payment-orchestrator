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

export async function queueMail(client: PoolClient, key: Buffer, merchant: string, id: string, message: Message, expires?: Date, trial?: string) {
  if (message.to.endsWith('@anonymized.invalid')) return;
  await client.query(`INSERT INTO email_outbox (id, merchant_id, message_ciphertext, expires_at, trial_subscription_id) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (id) DO NOTHING`, [id, merchant, encrypt(JSON.stringify(message), key, 'email:' + id), expires ?? null, trial ?? null]);
}

export async function sendMailOne(db: Pool, key: Buffer, send?: MailSender) {
  if (!send) return;
  const { rows: [job] } = await db.query<{ id: string; attempts: number; message_ciphertext: string }>(`
    WITH due AS (
      SELECT id FROM email_outbox WHERE sent_at IS NULL AND sending_at IS NULL AND attempts < 8
      AND next_attempt_at <= now() AND (expires_at IS NULL OR expires_at > now())
      AND (checkout_recovery_id IS NULL OR EXISTS (
        SELECT 1 FROM checkout_recovery r
        JOIN charges c ON (c.merchant_id, c.id) = (r.merchant_id, r.charge_id)
        JOIN customers p ON (p.merchant_id, p.id) = (r.merchant_id, r.customer_id)
        WHERE r.charge_id = email_outbox.checkout_recovery_id AND c.status = 'pending' AND p.anonymized_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM checkout_recovery_unsubscribes u WHERE (u.merchant_id, u.customer_id) = (r.merchant_id, r.customer_id))
      ))
      AND (trial_subscription_id IS NULL OR EXISTS (
        SELECT 1 FROM subscriptions s JOIN plans p ON (p.merchant_id, p.id) = (s.merchant_id, s.plan_id)
        JOIN customers c ON (c.merchant_id, c.id) = (s.merchant_id, s.customer_id)
        WHERE (s.merchant_id, s.id) = (email_outbox.merchant_id, email_outbox.trial_subscription_id)
          AND s.status = 'active' AND s.period_number = 0 AND s.paused_at IS NULL
          AND NOT s.cancel_at_period_end AND c.anonymized_at IS NULL
          AND sandbox_billing_now(s.merchant_id) >= s.trial_ends_at - p.trial_reminder_days * interval '24 hours'
          AND sandbox_billing_now(s.merchant_id) < s.trial_ends_at
      ))
      ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE email_outbox e SET attempts = e.attempts + 1, sending_at = clock_timestamp()
      FROM due WHERE e.id = due.id RETURNING e.id, e.attempts, e.message_ciphertext`);
  if (!job) return;
  try {
    const message: Message = JSON.parse(decrypt(job.message_ciphertext, key, 'email:' + job.id));
    await send({ ...message, messageId: `<${digest(job.id)}@orquestrador.invalid>` });
  } catch (failure) {
    const code = failure && typeof failure === 'object' && 'responseCode' in failure ? failure.responseCode : undefined;
    if (typeof code === 'number' && code >= 400 && code < 500) {
      await db.query("UPDATE email_outbox SET sending_at = NULL, next_attempt_at = now() + $2 * interval '1 second' WHERE id = $1",
        [job.id, 15 * 2 ** (job.attempts - 1)]);
      return 'retry';
    }
    return 'held';
  }
  await db.query("UPDATE email_outbox SET sent_at = now(), sending_at = NULL, message_ciphertext = '' WHERE id = $1", [job.id]);
  return 'sent';
}
