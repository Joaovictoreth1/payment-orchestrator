import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { recordEvent } from './charge-events.ts';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';
import type { Language } from './language.ts';
import { sandboxCheckoutUrl } from './providers.ts';

const signature = (key: Buffer, charge: string) => createHmac('sha256', key)
  .update('checkout-recovery-unsubscribe:v1:' + charge).digest('base64url');

export function validRecoveryUnsubscribe(key: Buffer, charge: string, token: string) {
  return /^[\w-]{43}$/.test(token) && timingSafeEqual(Buffer.from(token), Buffer.from(signature(key, charge)));
}

export async function recoveryConsent(db: Pool, merchant: string, charge: string) {
  const { rows: [row] } = await db.query<{ opted_in: boolean; available: boolean }>(`
    SELECT EXISTS (SELECT 1 FROM checkout_recovery r WHERE r.charge_id = c.id) AS opted_in,
      NOT EXISTS (SELECT 1 FROM checkout_recovery_unsubscribes u WHERE (u.merchant_id, u.customer_id) = (c.merchant_id, c.customer_id))
        AND NOT EXISTS (SELECT 1 FROM catalog_link_reservations r WHERE (r.merchant_id, r.charge_id) = (c.merchant_id, c.id))
        AND p.anonymized_at IS NULL AND s.created_at > now() - interval '23 hours' AS available
    FROM checkout_sessions s JOIN charges c ON (c.merchant_id, c.id) = (s.merchant_id, s.charge_id)
    JOIN customers p ON (p.merchant_id, p.id) = (c.merchant_id, c.customer_id)
    WHERE c.merchant_id = $1 AND c.id = $2 AND c.status = 'pending'`, [merchant, charge]);
  return row;
}

export function scheduleCheckoutRecovery(db: Pool, merchant: string, charge: string, baseUrl: string, key: Buffer, language: Language) {
  return transaction(db, async (client) => {
    const { rows: [buyer] } = await client.query<{ id: string; email: string }>(`
      SELECT p.id, p.email FROM charges c JOIN customers p ON (p.merchant_id, p.id) = (c.merchant_id, c.customer_id)
      WHERE c.merchant_id = $1 AND c.id = $2 AND p.anonymized_at IS NULL FOR NO KEY UPDATE OF p`, [merchant, charge]);
    if (!buyer) return false;
    const { rows: [cart] } = await client.query<{ due_at: Date; expires_at: Date }>(`
      SELECT now() + interval '1 hour' AS due_at, s.created_at + interval '24 hours' AS expires_at
      FROM checkout_sessions s JOIN charges c ON (c.merchant_id, c.id) = (s.merchant_id, s.charge_id)
      WHERE c.merchant_id = $1 AND c.id = $2 AND c.status = 'pending'
        AND s.created_at > now() - interval '23 hours'
        AND NOT EXISTS (SELECT 1 FROM catalog_link_reservations r WHERE (r.merchant_id, r.charge_id) = (c.merchant_id, c.id))
        AND NOT EXISTS (SELECT 1 FROM checkout_recovery_unsubscribes WHERE merchant_id = $1 AND customer_id = $3)
        AND NOT EXISTS (SELECT 1 FROM checkout_recovery
          WHERE merchant_id = $1 AND customer_id = $3 AND opted_in_at > now() - interval '24 hours')
      FOR UPDATE OF c`, [merchant, charge, buyer.id]);
    if (!cart) return false;
    const mailId = 'checkout-recovery:' + charge;
    const saved = await client.query(`INSERT INTO checkout_recovery (merchant_id, charge_id, customer_id)
      VALUES ($1,$2,$3) ON CONFLICT (charge_id) DO NOTHING`, [merchant, charge, buyer.id]);
    if (!saved.rowCount) return false;
    const resume = sandboxCheckoutUrl(baseUrl, charge, key) + '?lang=' + language;
    const unsubscribe = baseUrl + '/checkout-unsubscribe/' + charge + '.' + signature(key, charge) + '?lang=' + language;
    const en = language === 'en';
    await queueMail(client, key, merchant, mailId, {
      to: buyer.email, subject: en ? 'Your sandbox checkout reminder' : 'Lembrete do checkout sandbox',
      text: en ? `Continue your test checkout:\n${resume}\n\nUnsubscribe from reminders for this store:\n${unsubscribe}\nNo real money will move.`
        : `Continue seu checkout de teste:\n${resume}\n\nCancele os lembretes desta loja:\n${unsubscribe}\nNenhum dinheiro será movimentado.`,
    }, cart.expires_at);
    await client.query('UPDATE email_outbox SET next_attempt_at = $2, checkout_recovery_id = $3 WHERE id = $1',
      [mailId, cart.due_at, charge]);
    await recordEvent(client, merchant, charge, 'checkout.recovery_opted_in');
    return true;
  });
}

export function unsubscribeCheckoutRecovery(db: Pool, charge: string) {
  return transaction(db, async (client) => {
    const { rows: [row] } = await client.query<{ merchant_id: string; id: string }>(`
      SELECT p.merchant_id, p.id FROM checkout_recovery r JOIN customers p ON (p.merchant_id, p.id) = (r.merchant_id, r.customer_id)
      WHERE r.charge_id = $1 FOR NO KEY UPDATE OF p`, [charge]);
    if (!row) return false;
    const args = [row.merchant_id, row.id];
    await client.query(`INSERT INTO checkout_recovery_unsubscribes (merchant_id, customer_id) VALUES ($1, $2)
      ON CONFLICT DO NOTHING`, args);
    await client.query(`DELETE FROM email_outbox e USING checkout_recovery r
      WHERE r.merchant_id = $1 AND r.customer_id = $2 AND e.checkout_recovery_id = r.charge_id
        AND e.sent_at IS NULL AND e.sending_at IS NULL`, args);
    return true;
  });
}
