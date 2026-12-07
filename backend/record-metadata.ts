import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

export const tagLimit = 20;
export const tagPattern = '^[a-z0-9][a-z0-9_-]{0,31}$';
export const metadataValueLimit = 256;
const tagSyntax = new RegExp(tagPattern);
export type RecordMetadata = { tags: string[]; metadata: Record<string, string> };

export function parseTag(value: unknown) {
  if (typeof value !== 'string' || value.length > 64) return;
  const tag = value.trim().toLowerCase();
  return tagSyntax.test(tag) ? tag : undefined;
}

export function parseRecordMetadata({ tags, metadata }: Record<string, unknown>): RecordMetadata | undefined {
  if (!Array.isArray(tags) || tags.length > tagLimit || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return;
  const parsed = tags.map(parseTag);
  if (parsed.some((tag) => tag === undefined) || new Set(parsed).size !== parsed.length) return;
  const fields = Object.entries(metadata);
  if (fields.length > tagLimit || fields.some(([key, value]) => !tagSyntax.test(key) || typeof value !== 'string' ||
    [...value].length > metadataValueLimit || [...value].some((ch) => {
      const code = ch.codePointAt(0)!;
      return code < 32 || code === 127 || (code >= 0xd800 && code <= 0xdfff);
    }))) return;
  return { tags: (parsed as string[]).sort(), metadata: Object.fromEntries(fields) };
}

export function writeRecordMetadata(db: Pool, merchant: string, collection: 'charges' | 'customers', id: string,
  { tags, metadata }: RecordMetadata, actor: Actor, authorize: (client: PoolClient) => Promise<void>) {
  const eligible = collection === 'charges' ? "kind = 'charge'" : 'anonymized_at IS NULL';
  return transaction(db, async (client) => {
    await authorize(client);
    const args = [merchant, id];
    const { rows: [current] } = await client.query<RecordMetadata & { unchanged: boolean }>(`
      SELECT tags, metadata, tags @> $3::text[] AND tags <@ $3::text[] AND metadata = $4::jsonb AS unchanged
      FROM ${collection} WHERE merchant_id = $1 AND id = $2 AND ${eligible} FOR UPDATE`, [...args, tags, metadata]);
    if (!current) return;
    if (current.unchanged) return { id, tags: current.tags, metadata: current.metadata };
    await client.query(`UPDATE ${collection} SET tags = $3, metadata = $4 WHERE merchant_id = $1 AND id = $2`,
      [...args, tags, metadata]);
    await audit(client, merchant, actor, collection === 'charges' ? 'charge.metadata_updated' : 'customer.metadata_updated', id);
    return { id, tags, metadata };
  });
}
