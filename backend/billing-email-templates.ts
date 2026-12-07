import type { Pool, PoolClient } from 'pg';
import { billingEmailAmount, defaultBillingEmails, renderBillingEmail, type BillingEmailKind, type BillingEmailTemplate } from './billing-email-render.ts';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';
import { audit, type Actor } from './teams.ts';

type Template = BillingEmailTemplate & { kind: BillingEmailKind };

export async function readBillingEmails(db: Pool, merchant: string) {
  const { rows } = await db.query<Template>('SELECT kind, subject, intro, footer FROM merchant_billing_emails WHERE merchant_id = $1', [merchant]);
  const result = { ...defaultBillingEmails };
  for (const { kind, ...template } of rows) result[kind] = template;
  return result;
}

export function saveBillingEmail(db: Pool, merchant: string, actor: Actor, template: Template) {
  const { kind, subject, intro, footer } = template;
  return transaction(db, async (client) => {
    if (actor.kind === 'user' && !(await client.query(
      "SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE", [merchant, actor.id])).rowCount) return;
    const change = await client.query(`
      INSERT INTO merchant_billing_emails (merchant_id, kind, subject, intro, footer) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (merchant_id, kind) DO UPDATE SET subject = EXCLUDED.subject, intro = EXCLUDED.intro, footer = EXCLUDED.footer
      WHERE (merchant_billing_emails.subject, merchant_billing_emails.intro, merchant_billing_emails.footer)
        IS DISTINCT FROM (EXCLUDED.subject, EXCLUDED.intro, EXCLUDED.footer)`, [merchant, kind, subject, intro, footer]);
    if (change.rowCount) await audit(client, merchant, actor, `billing_email.${kind}_updated`, merchant);
    return template;
  });
}

export async function queueBillingEmail(client: PoolClient, key: Buffer, merchant: string, kind: BillingEmailKind,
  { chargeId, cents, to, link, expires, platformDefault = false }:
  { chargeId: string; cents: number; to: string; link: string; expires?: Date; platformDefault?: boolean }) {
  const template = platformDefault ? undefined : (await client.query<BillingEmailTemplate>(
    'SELECT subject, intro, footer FROM merchant_billing_emails WHERE merchant_id = $1 AND kind = $2', [merchant, kind])).rows[0];
  const message = renderBillingEmail(kind, template ?? defaultBillingEmails[kind], { amount: billingEmailAmount(cents), charge_id: chargeId }, link);
  const id = (kind === 'receipt' ? 'receipt:' : 'invoice-overdue:') + chargeId;
  await queueMail(client, key, merchant, id, { to, ...message }, expires);
}
