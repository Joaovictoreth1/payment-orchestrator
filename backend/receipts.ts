import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { queueMail } from './email.ts';
import { audit } from './teams.ts';

export async function configureReceiptLimits(db: Pool, account = '30', recipient = '3') {
  if (!/^[1-9]\d{0,8}$/.test(account)) throw new Error('Invalid SANDBOX_RECEIPTS_PER_ACCOUNT');
  if (!/^[1-9]\d{0,8}$/.test(recipient)) throw new Error('Invalid SANDBOX_RECEIPTS_PER_RECIPIENT');
  await db.query('UPDATE sandbox_receipt_limits SET per_account = $1, per_recipient = $2', [account, recipient]);
}

export async function queueReceipt(client: PoolClient, key: Buffer, charge: { id: string; merchant_id: string; provider: string },
  message: Parameters<typeof queueMail>[4]) {
  const { id, merchant_id: merchant, provider } = charge;
  if (provider === 'sandbox') {
    const recipient = createHmac('sha256', key).update('receipt-recipient:' + message.to.trim().toLowerCase()).digest('hex');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['receipt-account:' + merchant]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['receipt-recipient:' + recipient]);
    const { rows: [{ allowed }] } = await client.query<{ allowed: boolean }>(`
      SELECT (SELECT count(*) FROM sandbox_receipt_quota
        WHERE merchant_id = $1 AND queued_at > statement_timestamp() - interval '24 hours') < per_account
      AND (SELECT count(*) FROM sandbox_receipt_quota
        WHERE recipient_hash = $2 AND queued_at > statement_timestamp() - interval '24 hours') < per_recipient AS allowed
      FROM sandbox_receipt_limits`, [merchant, recipient]);
    if (!allowed) {
      await audit(client, merchant, { kind: 'system', id: merchant, ip: null }, 'receipt.quota_skipped', id);
      return;
    }
    await client.query('INSERT INTO sandbox_receipt_quota (merchant_id, recipient_hash) VALUES ($1, $2)', [merchant, recipient]);
  }
  await queueMail(client, key, merchant, 'receipt:' + id, message);
}

export async function pruneReceiptQuota(db: Pool) {
  await db.query("DELETE FROM sandbox_receipt_quota WHERE queued_at <= statement_timestamp() - interval '24 hours'");
}
