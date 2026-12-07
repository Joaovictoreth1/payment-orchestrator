import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

export const savedViewScreens = ['charges', 'customers'] as const;
export const savedChargeStatuses = ['processing', 'pending', 'approved', 'declined', 'unknown', 'partially_refunded',
  'refunded', 'expired', 'requires_review'] as const;
export const savedChargeMethods = ['PIX', 'CARD', 'BOLETO'] as const;
export const savedChargeSorts = ['newest', 'oldest', 'highest', 'lowest'] as const;
export const savedCustomerStatuses = ['active', 'anonymized'] as const;
export const savedCustomerSorts = ['newest', 'oldest', 'name'] as const;

type Screen = typeof savedViewScreens[number];
type Filters = Record<string, string>;
const fields = 'id, screen, name, filters, created_at';
const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString().slice(0, 10) === value;
const hasControl = (value: string) => [...value].some((char) => char < ' ' || char === '\u007f');

export function savedViewInput(input: Record<string, unknown>) {
  const { screen, name, filters } = input;
  if ((screen !== 'charges' && screen !== 'customers') || typeof name !== 'string' || !name.trim() || name.trim().length > 64
    || hasControl(name) || !filters || typeof filters !== 'object' || Array.isArray(filters)) return;
  const valid: Filters = {};
  for (const [key, value] of Object.entries(filters)) {
    if (typeof value !== 'string' || hasControl(value)) return;
    if (key === 'query' && value.length <= 128) valid.query = value.trim();
    else if (key === 'status' && (!value || (screen === 'charges' ? savedChargeStatuses : savedCustomerStatuses).some((item) => item === value))) valid.status = value;
    else if (key === 'sort' && (screen === 'charges' ? savedChargeSorts : savedCustomerSorts).some((item) => item === value)) valid.sort = value;
    else if (screen === 'charges' && key === 'method' && (!value || savedChargeMethods.some((item) => item === value))) valid.method = value;
    else if (screen === 'charges' && (key === 'from' || key === 'to') && (!value || day(value))) valid[key] = value;
    else return;
  }
  if (valid.from && valid.to && valid.from > valid.to) return;
  return { screen, name: name.trim(), filters: valid } satisfies { screen: Screen; name: string; filters: Filters };
}

export async function listSavedViews(db: Pool, merchant: string, user: string) {
  const { rows } = await db.query(`SELECT ${fields} FROM dashboard_saved_views
    WHERE merchant_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC`, [merchant, user]);
  return rows;
}

export function createSavedView(db: Pool, merchant: string, actor: Actor, input: NonNullable<ReturnType<typeof savedViewInput>>) {
  return transaction(db, async (client) => {
    if (!(await client.query('SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 FOR SHARE',
      [merchant, actor.id])).rowCount) return { error: 'forbidden' as const };
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['saved-views:' + merchant + ':' + actor.id]);
    const keys = [merchant, actor.id, input.screen, input.name];
    const existing = (await client.query(`SELECT ${fields} FROM dashboard_saved_views
      WHERE merchant_id = $1 AND user_id = $2 AND screen = $3 AND name = $4`, keys)).rows[0];
    if (existing) {
      const same = (await client.query<{ same: boolean }>('SELECT $1::jsonb = $2::jsonb AS same', [existing.filters, input.filters])).rows[0].same;
      return same ? { item: existing, created: false } : { error: 'duplicate' as const };
    }
    const { rows: [item] } = await client.query(`INSERT INTO dashboard_saved_views (merchant_id, user_id, screen, name, filters, id)
      SELECT $1, $2, $3, $4, $5, $6 WHERE (SELECT count(*) FROM dashboard_saved_views
        WHERE merchant_id = $1 AND user_id = $2 AND screen = $3) < 20 RETURNING ${fields}`,
    [...keys, input.filters, randomUUID()]);
    if (!item) return { error: 'limit' as const };
    await audit(client, merchant, actor, 'dashboard.view_saved', item.id);
    return { item, created: true };
  });
}

export function removeSavedView(db: Pool, merchant: string, actor: Actor, id: string) {
  return transaction(db, async (client) => {
    const { rowCount } = await client.query('DELETE FROM dashboard_saved_views WHERE merchant_id = $1 AND user_id = $2 AND id = $3',
      [merchant, actor.id, id]);
    if (rowCount) await audit(client, merchant, actor, 'dashboard.view_removed', id);
  });
}
