import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import type { RecipientPosition } from './recipient-cursor.ts';
import { audit, type Actor } from './teams.ts';

type Split = { recipient_id: string; kind: 'fixed' | 'percent'; value: number };
type Recipient = { id: string; name: string; created_at: Date };

export function validateSplits(input: unknown): Split[] | undefined {
  if (!Array.isArray(input) || input.length > 20) return;
  const splits: Split[] = [];
  const recipients = new Set<string>();
  for (const raw of input as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 3) return;
    const { recipient_id: recipient, kind, value } = raw as Record<string, unknown>;
    if (typeof recipient !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(recipient)
      || (kind !== 'fixed' && kind !== 'percent') || typeof value !== 'number' || !Number.isInteger(value)
      || value < 1 || value > (kind === 'percent' ? 10_000 : 100_000_000)) return;
    const id = recipient.toLowerCase();
    if (recipients.has(id)) return;
    recipients.add(id);
    splits.push({ recipient_id: id, kind, value });
  }
  return splits;
}

export async function allocateSplits(client: PoolClient, merchant: string, gross: number, splits: Split[]) {
  const { rows: [{ fee_bps: fee }] } = await client.query<{ fee_bps: number }>('SELECT fee_bps FROM sandbox_ledger_settings');
  const net = gross - Math.floor(gross * fee / 10_000);
  const percent = splits.reduce((sum, split) => sum + (split.kind === 'percent' ? split.value : 0), 0);
  const fixed = splits.reduce((sum, split) => sum + (split.kind === 'fixed' ? split.value : 0), 0);
  if (fixed * 10_000 + percent * net > net * 10_000 || percent > 10_000) return;
  const recipients = await client.query('SELECT id FROM recipients WHERE merchant_id = $1 AND id = ANY($2::uuid[])',
    [merchant, splits.map(({ recipient_id }) => recipient_id)]);
  if (recipients.rowCount !== splits.length) return;
  const allocations = splits.map(({ recipient_id, kind, value }) => ({
    recipient_id, amount_cents: kind === 'fixed' ? value : Math.floor(net * value / 10_000),
  }));
  return { fee, allocations };
}

export async function saveSplits(client: PoolClient, merchant: string, charge: string,
  allocations: NonNullable<Awaited<ReturnType<typeof allocateSplits>>>['allocations']) {
  await client.query(`INSERT INTO charge_splits
    SELECT $1, $2, recipient_id, amount_cents FROM jsonb_to_recordset($3) AS s(recipient_id uuid, amount_cents integer)`,
  [merchant, charge, JSON.stringify(allocations)]);
}

export function createRecipient(db: Pool, merchant: string, name: string, actor: Actor) {
  return transaction(db, async (client) => {
    const { rows: [recipient] } = await client.query<Recipient>(
      'INSERT INTO recipients (merchant_id, id, name) VALUES ($1, $2, $3) RETURNING id, name, created_at', [merchant, randomUUID(), name]);
    await audit(client, merchant, actor, 'recipient.created', recipient.id);
    return { ...recipient, pending_cents: '0', available_cents: '0' };
  });
}

export function listRecipients(db: Pool, merchant: string, limit: number, start: number | RecipientPosition) {
  const byOffset = typeof start === 'number';
  return db.query<Recipient & { pending_cents: string; available_cents: string; cursor_timestamp: string }>(`
    SELECT r.id, r.name, r.created_at, balance.*,
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_timestamp FROM (
      SELECT * FROM recipients WHERE merchant_id = $1
      ${byOffset ? '' : 'AND (created_at, id) < ($3::timestamptz, $4::uuid)'}
      ORDER BY created_at DESC, id DESC LIMIT $2 ${byOffset ? 'OFFSET $3' : ''}
    ) r CROSS JOIN LATERAL (
      SELECT COALESCE(sum(e.amount_cents) FILTER (WHERE available_at <= statement_timestamp()), 0)::text AS available_cents,
        COALESCE(sum(e.amount_cents) FILTER (WHERE available_at > statement_timestamp()), 0)::text AS pending_cents
      FROM recipient_entries e WHERE e.merchant_id = r.merchant_id AND e.recipient_id = r.id
    ) balance ORDER BY r.created_at DESC, r.id DESC`, [merchant, limit, ...(byOffset ? [start] : [start.timestamp, start.id])]);
}
