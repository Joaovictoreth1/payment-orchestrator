import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { digest, insertUser, login, session, token, type Role } from './auth.ts';
import { transaction } from './db.ts';
import { queueMail } from './email.ts';

export type Actor = { kind: 'user' | 'api_key' | 'system'; id: string; ip: string | null };

export async function audit(client: PoolClient, merchant: string, actor: Actor, action: string, target: string) {
  await client.query(`INSERT INTO audit_log (merchant_id, actor_kind, actor_id, ip, action, target_id)
    VALUES ($1, $2, $3, $4, $5, $6)`, [merchant, actor.kind, actor.id, actor.ip, action, target]);
}

async function lockMerchant(client: PoolClient, merchant: string) {
  await client.query('SELECT id FROM merchants WHERE id = $1 FOR NO KEY UPDATE', [merchant]);
}

async function isOwner(client: PoolClient, merchant: string, user: string) {
  return (await client.query("SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner'", [merchant, user])).rowCount;
}

export async function createInvite(db: Pool, merchant: string, actor: Actor, email: string, role: Role, baseUrl: string, key: Buffer) {
  return transaction(db, async (client) => {
    await lockMerchant(client, merchant);
    if (!await isOwner(client, merchant, actor.id)) return;
    const recipient = digest(email);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['invite-actor:' + actor.id]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['invite-recipient:' + recipient]);
    const { rows: [{ retry_after: retryAfter, can_email: canEmail }] } = await client.query<{ retry_after: number | null; can_email: boolean }>(`
      SELECT CASE WHEN count(*) >= 10 THEN
        ceil(extract(epoch FROM min(queued_at) + interval '24 hours' - statement_timestamp()))::int END AS retry_after,
        (SELECT count(*) < 3 FROM invite_mail_quota WHERE recipient_hash = $2 AND emailed
         AND queued_at > statement_timestamp() - interval '24 hours') AS can_email
      FROM invite_mail_quota WHERE actor_id = $1 AND queued_at > statement_timestamp() - interval '24 hours'`, [actor.id, recipient]);
    if (retryAfter !== null) return { retryAfter };
    await client.query("DELETE FROM invite_mail_quota WHERE queued_at <= statement_timestamp() - interval '24 hours'");
    const secret = token();
    const { rows: [invite] } = await client.query<{ id: string; expires_at: Date }>(`
      INSERT INTO merchant_invites (id, merchant_id, email, role, token_hash, expires_at)
      VALUES ($1, $2, $3, $4, $5, now() + interval '24 hours') RETURNING id, expires_at`,
    [randomUUID(), merchant, email, role, digest(secret)]);
    await audit(client, merchant, actor, 'member.invited', invite.id);
    const url = new URL(`/app#invite=${secret}`, baseUrl).href;
    if (canEmail) await queueMail(client, key, merchant, 'invite:' + invite.id, {
      to: email, subject: 'Convite da equipe · Orquestrador', text: `Aceite seu convite sandbox em até 24 horas:\n${url}`,
    }, invite.expires_at);
    await client.query('INSERT INTO invite_mail_quota (actor_id, recipient_hash, emailed) VALUES ($1, $2, $3)', [actor.id, recipient, canEmail]);
    return { ...invite, url };
  });
}

export async function acceptInvite(db: Pool, secret: string, password: string | undefined, currentUser: string | undefined,
  ip: string | null, authorize: (client: PoolClient, user: string) => Promise<boolean>) {
  return transaction(db, async (client) => {
    const hash = digest(secret);
    const { rows: [candidate] } = await client.query<{ merchant_id: string }>(`
      SELECT merchant_id FROM merchant_invites
      WHERE token_hash = $1 AND expires_at > clock_timestamp() AND accepted_at IS NULL`, [hash]);
    if (!candidate) return { error: 'invalid' as const };
    await lockMerchant(client, candidate.merchant_id);
    const { rows: [invite] } = await client.query<{ id: string; merchant_id: string; email: string; role: Role }>(`
      SELECT id, merchant_id, email, role FROM merchant_invites
      WHERE token_hash = $1 AND expires_at > clock_timestamp() AND accepted_at IS NULL`, [hash]);
    if (!invite) return { error: 'invalid' as const };
    let user: string | undefined;
    if (currentUser && !password) {
      user = (await client.query<{ id: string }>('SELECT id FROM users WHERE id = $1 AND email = $2', [currentUser, invite.email])).rows[0]?.id;
    } else if (password) {
      const exists = (await client.query('SELECT 1 FROM users WHERE email = $1', [invite.email])).rowCount;
      user = exists || password.length < 12 ? await login(client, invite.email, password) : await insertUser(client, invite.email, password);
    }
    if (!user) return { error: 'credentials' as const };
    if (!await authorize(client, user)) return { error: 'totp' as const };
    await client.query('INSERT INTO merchant_members VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [invite.merchant_id, user, invite.role]);
    await client.query('UPDATE merchant_invites SET accepted_at = now() WHERE id = $1', [invite.id]);
    await client.query("DELETE FROM email_outbox WHERE id = $1 AND sent_at IS NULL", ['invite:' + invite.id]);
    await audit(client, invite.merchant_id, { kind: 'user', id: user, ip }, 'member.accepted', user);
    return { merchant: invite.merchant_id, session: await session(client, user, invite.merchant_id) };
  });
}

export async function changeMember(db: Pool, merchant: string, actor: Actor, member: string, role: Role | null, customRole: string | null = null) {
  return transaction(db, async (client) => {
    await lockMerchant(client, merchant);
    if (!await isOwner(client, merchant, actor.id)) return 'forbidden';
    const { rows: [current] } = await client.query<{ role: Role; custom_role_id: string | null }>(
      'SELECT role, custom_role_id FROM merchant_members WHERE merchant_id = $1 AND user_id = $2', [merchant, member],
    );
    if (!current) return 'missing';
    if (role === current.role && customRole === current.custom_role_id) return;
    if (customRole && !(await client.query('SELECT 1 FROM custom_team_roles WHERE merchant_id = $1 AND id = $2',
      [merchant, customRole])).rowCount) return 'missing-role';
    if (current.role === 'owner' && role !== 'owner') {
      const { rows: [owners] } = await client.query<{ count: number }>(
        "SELECT count(*)::int FROM merchant_members WHERE merchant_id = $1 AND role = 'owner'", [merchant],
      );
      if (owners.count <= 1) return 'last-owner';
    }
    if (role) await client.query('UPDATE merchant_members SET role = $3, custom_role_id = $4 WHERE merchant_id = $1 AND user_id = $2',
      [merchant, member, role, customRole]);
    else {
      await client.query('DELETE FROM merchant_members WHERE merchant_id = $1 AND user_id = $2', [merchant, member]);
      await client.query(`WITH revoked AS (
        DELETE FROM merchant_invites WHERE merchant_id = $1
        AND email = (SELECT email FROM users WHERE id = $2) AND accepted_at IS NULL RETURNING id
      ) DELETE FROM email_outbox WHERE sent_at IS NULL AND id IN (SELECT 'invite:' || id FROM revoked)`, [merchant, member]);
    }
    await audit(client, merchant, actor, customRole ? 'member.role.custom' : role ? `member.role.${role}` : 'member.removed', member);
  });
}
