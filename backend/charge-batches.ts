import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Providers } from './charges.ts';
import { transaction } from './db.ts';
import { publicRefund, refundCharge, type refundReasons } from './refunds.ts';
import { audit, type Actor } from './teams.ts';

export const batchChargeLimit = 20;
export const tagLimit = 20;
export const tagPattern = '^[a-z0-9][a-z0-9_-]{0,31}$';
const tagSyntax = new RegExp(tagPattern);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function parseTag(value: unknown) {
  if (typeof value !== 'string' || value.length > 64) return;
  const tag = value.trim().toLowerCase();
  return tagSyntax.test(tag) ? tag : undefined;
}

export function parseChargeSelection(input: unknown) {
  if (!Array.isArray(input) || input.length < 1 || input.length > batchChargeLimit) return;
  if (!input.every((id) => typeof id === 'string' && uuid.test(id))) return;
  const ids = [...new Set(input.map((id) => id.toLowerCase()))].sort();
  return ids.length === input.length ? ids : undefined;
}

type Authorize = (client: PoolClient) => Promise<void>;
type Reason = typeof refundReasons[number];
type BatchResult = { charge_id: string; refund: ReturnType<typeof publicRefund> } |
  { charge_id: string; error: NonNullable<Awaited<ReturnType<typeof refundCharge>>['error']> };

export function tagChargeBatch(db: Pool, merchant: string, ids: string[], tag: string, actor: Actor, authorize: Authorize) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows } = await client.query<{ id: string; tags: string[] }>(`
      SELECT id, tags FROM charges WHERE merchant_id = $1 AND id = ANY($2::uuid[]) AND kind = 'charge'
      ORDER BY id FOR UPDATE`, [merchant, ids]);
    if (rows.length !== ids.length) return { error: 'missing' as const };
    const changed = rows.filter((row) => !row.tags.includes(tag));
    if (changed.some((row) => row.tags.length >= tagLimit)) return { error: 'limit' as const };
    if (changed.length) {
      await client.query(`UPDATE charges SET tags = array_append(tags, $3)
        WHERE merchant_id = $1 AND id = ANY($2::uuid[])`, [merchant, changed.map(({ id }) => id), tag]);
      for (const { id } of changed) await audit(client, merchant, actor, 'charge.tag_added', id);
    }
    return { items: rows.map(({ id, tags }) => ({ id, tags: tags.includes(tag) ? tags : [...tags, tag] })) };
  });
}

export async function refundChargeBatch(db: Pool, providers: Providers, merchant: string, ids: string[], reason: Reason | null,
  key: string, actor: Actor, authorize: Authorize) {
  const fingerprint = JSON.stringify([ids, reason]);
  const prepared = await transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`refund-batch:${merchant}:${key}`]);
    const { rows: [existing] } = await client.query<{ id: string; fingerprint: string; result: BatchResult[] | null }>(
      'SELECT id, fingerprint, result FROM charge_refund_batches WHERE merchant_id = $1 AND request_key = $2', [merchant, key]);
    if (existing) return existing.fingerprint === fingerprint ? { batch: existing } : { error: 'conflict' as const };
    const selected = await client.query(`SELECT id FROM charges WHERE merchant_id = $1 AND id = ANY($2::uuid[]) AND kind = 'charge'`,
      [merchant, ids]);
    if (selected.rowCount !== ids.length) return { error: 'missing' as const };
    const id = randomUUID();
    await client.query('INSERT INTO charge_refund_batches (merchant_id, id, request_key, fingerprint) VALUES ($1, $2, $3, $4)',
      [merchant, id, key, fingerprint]);
    await audit(client, merchant, actor, 'refund.batch_requested', id);
    return { batch: { id, result: null } };
  });
  if (!prepared.batch) return { error: prepared.error };
  if (prepared.batch.result) return { items: prepared.batch.result };
  const items: BatchResult[] = [];
  for (const id of ids) {
    const itemKey = 'batch:' + createHash('sha256').update(prepared.batch.id + ':' + id).digest('hex');
    const { refund, error } = await refundCharge(db, providers, merchant, id, itemKey, null, actor, reason, authorize);
    items.push(refund ? { charge_id: id, refund: publicRefund(refund) } : { charge_id: id, error: error ?? 'missing' });
  }
  const { rows: [stored] } = await db.query<{ result: BatchResult[] }>(`
    UPDATE charge_refund_batches SET result = COALESCE(result, $3::jsonb) WHERE merchant_id = $1 AND id = $2 RETURNING result`,
  [merchant, prepared.batch.id, JSON.stringify(items)]);
  return { items: stored.result };
}
