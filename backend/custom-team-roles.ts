import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

export const teamGrants = ['customers:create', 'catalog:edit', 'plans:create', 'subscriptions:manage'] as const;
export type TeamGrant = typeof teamGrants[number];

export function validTeamGrants(value: unknown): value is TeamGrant[] {
  return Array.isArray(value) && value.length > 0 && value.length <= teamGrants.length
    && new Set(value).size === value.length && value.every((item) => teamGrants.includes(item));
}

export function grantFor(method: string | undefined, resource: string): TeamGrant | undefined {
  if (method === 'POST') {
    if (resource === 'customers') return 'customers:create';
    if (resource === 'plans') return 'plans:create';
    if (resource === 'subscriptions' || /^subscriptions\/[^/]+\/(cancel|pause|resume|plan-changes|plan-change-preview|usage-records)$/.test(resource)) {
      return 'subscriptions:manage';
    }
    if (resource === 'catalog-products' || resource === 'catalog-prices') return 'catalog:edit';
  }
  if (method === 'DELETE' && /^catalog-(products|prices)\/[^/]+$/.test(resource)) return 'catalog:edit';
}

export async function canManage(client: PoolClient, merchant: string, user: string, grant?: TeamGrant) {
  const { rows: [member] } = await client.query<{ role: string; custom_role_id: string | null }>(`
    SELECT role, custom_role_id FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 FOR SHARE`, [merchant, user]);
  if (!member) return false;
  if (member.role === 'admin' || member.role === 'owner') return true;
  if (!grant || !member.custom_role_id) return false;
  return Boolean((await client.query(`SELECT 1 FROM custom_team_roles
    WHERE merchant_id = $1 AND id = $2 AND $3 = ANY(permissions) FOR SHARE`, [merchant, member.custom_role_id, grant])).rowCount);
}

export async function customRoles(db: Pool, merchant: string) {
  return (await db.query(`SELECT id, name, permissions FROM custom_team_roles WHERE merchant_id = $1 ORDER BY name, id`, [merchant])).rows;
}

export function saveCustomRole(db: Pool, merchant: string, actor: Actor, name: string, permissions: TeamGrant[], id?: string) {
  return transaction(db, async (client) => {
    await client.query('SELECT id FROM merchants WHERE id = $1 FOR NO KEY UPDATE', [merchant]);
    if (!(await client.query(`
      SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE`, [merchant, actor.id])).rowCount) {
      return { error: 'forbidden' as const };
    }
    const normalized = teamGrants.filter((grant) => permissions.includes(grant));
    const duplicate = await client.query(`SELECT 1 FROM custom_team_roles WHERE merchant_id = $1 AND lower(name) = lower($2)
      AND id IS DISTINCT FROM $3::uuid`, [merchant, name, id ?? null]);
    if (duplicate.rowCount) return { error: 'duplicate' as const };
    const { rows: [item] } = id
      ? await client.query(`UPDATE custom_team_roles SET name = $3, permissions = $4
          WHERE merchant_id = $1 AND id = $2 RETURNING id, name, permissions`, [merchant, id, name, normalized])
      : await client.query(`INSERT INTO custom_team_roles (merchant_id, id, name, permissions)
          VALUES ($1,$2,$3,$4) RETURNING id, name, permissions`, [merchant, randomUUID(), name, normalized]);
    if (!item) return { error: 'missing' as const };
    await audit(client, merchant, actor, id ? 'team.role_updated' : 'team.role_created', item.id);
    return { item };
  });
}
