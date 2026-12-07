import type { Pool } from 'pg';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';
import { queueEvent } from './webhooks.ts';

export function queueTrialReminder(db: Pool, key: Buffer) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ id: string; merchant_id: string; email: string; trial_ends_at: Date }>(`
      SELECT s.id, s.merchant_id, c.email, s.trial_ends_at
      FROM subscriptions s JOIN plans p ON (p.merchant_id, p.id) = (s.merchant_id, s.plan_id)
      JOIN customers c ON (c.merchant_id, c.id) = (s.merchant_id, s.customer_id)
      WHERE s.status = 'active' AND s.period_number = 0 AND s.paused_at IS NULL
        AND NOT s.cancel_at_period_end AND c.anonymized_at IS NULL
        AND sandbox_billing_now(s.merchant_id) >= s.trial_ends_at - p.trial_reminder_days * interval '24 hours'
        AND sandbox_billing_now(s.merchant_id) < s.trial_ends_at
        AND NOT EXISTS (SELECT 1 FROM email_outbox e WHERE e.id = 'trial-ending:' || s.id)
      ORDER BY s.trial_ends_at, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED FOR SHARE OF c`);
    if (!job) return false;
    await queueMail(client, key, job.merchant_id, 'trial-ending:' + job.id, {
      to: job.email, subject: 'Avaliação sandbox terminando / Sandbox trial ending',
      text: 'Sua avaliação sandbox termina em breve. Nenhum dinheiro real será movimentado.\n\n' +
        'Your sandbox trial ends soon. No real money will move.',
    }, undefined, job.id);
    await queueEvent(client, job.merchant_id, 'subscription.trial_ending', { id: job.id, trial_ends_at: job.trial_ends_at }, null);
    return true;
  });
}
