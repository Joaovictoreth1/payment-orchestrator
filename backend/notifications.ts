import type { Pool, PoolClient } from 'pg';

export type NotificationPreferences = { payments: boolean; billing: boolean; catalog: boolean };
const defaults: NotificationPreferences = { payments: true, billing: true, catalog: true };

export function parseNotificationPreferences(body: Record<string, unknown>): NotificationPreferences | undefined {
  const { payments, billing, catalog } = body;
  if (typeof payments === 'boolean' && typeof billing === 'boolean' && typeof catalog === 'boolean') {
    return { payments, billing, catalog };
  }
}

export async function preferences(db: Pool, merchant: string, user: string) {
  const { rows } = await db.query<NotificationPreferences>(`
    SELECT payments, billing, catalog FROM notification_preferences WHERE merchant_id = $1 AND user_id = $2
  `, [merchant, user]);
  return rows[0] ?? defaults;
}

export async function savePreferences(db: Pool, merchant: string, user: string, settings: NotificationPreferences) {
  const { rows } = await db.query<NotificationPreferences>(`
    INSERT INTO notification_preferences (merchant_id, user_id, payments, billing, catalog)
    SELECT merchant_id, user_id, $3, $4, $5 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2
    ON CONFLICT (merchant_id, user_id) DO UPDATE SET payments = EXCLUDED.payments, billing = EXCLUDED.billing, catalog = EXCLUDED.catalog
    RETURNING payments, billing, catalog
  `, [merchant, user, settings.payments, settings.billing, settings.catalog]);
  return rows[0];
}

export function listNotifications(db: Pool, merchant: string, user: string, limit: number, offset: number) {
  return db.query(`SELECT id, event_type, target_id, created_at, read_at FROM notifications
    WHERE merchant_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
  [merchant, user, limit, offset]);
}

export async function markNotificationRead(db: Pool, merchant: string, user: string, id: string) {
  const { rowCount } = await db.query(`UPDATE notifications SET read_at = COALESCE(read_at, clock_timestamp())
    WHERE merchant_id = $1 AND user_id = $2 AND id = $3`, [merchant, user, id]);
  return Boolean(rowCount);
}

export async function notifyMembers(client: PoolClient, merchant: string, id: string, type: string, target: string) {
  if (type === 'webhook.auto_disabled') {
    await client.query(`INSERT INTO notifications (merchant_id, user_id, id, event_type, target_id)
      SELECT merchant_id, user_id, $2, $3, $4 FROM merchant_members
      WHERE merchant_id = $1 AND role IN ('owner', 'admin')`, [merchant, id, type, target]);
    return;
  }
  const category = type.startsWith('charge.') || type.startsWith('dispute.') || type.startsWith('payout.') ? 'payments'
    : type.startsWith('subscription.') || type.startsWith('quote.') || type.startsWith('credit_note.') ? 'billing'
    : type.startsWith('catalog.') || type.startsWith('checkout.') ? 'catalog' : null;
  if (!category) return;
  await client.query(`INSERT INTO notifications (merchant_id, user_id, id, event_type, target_id)
    SELECT m.merchant_id, m.user_id, $2, $3, $4 FROM merchant_members m
    LEFT JOIN notification_preferences p USING (merchant_id, user_id)
    WHERE m.merchant_id = $1 AND COALESCE(p.${category}, true)`, [merchant, id, type, target]);
}
