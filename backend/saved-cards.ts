import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createSandboxBillingCharge, type Charge } from './charges.ts';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';
import { queueEvent } from './webhooks.ts';

export const cardFixtures = ['visa', 'mastercard'] as const;
type Fixture = typeof cardFixtures[number];
type Card = { id: string; customer_id: string; fixture: Fixture; created_at: Date; revoked_at: Date | null };
type Authorize = (client: PoolClient) => Promise<void>;

function publicCard(card: Card) {
  const { id, customer_id, fixture, created_at, revoked_at } = card;
  return { id, customer_id, fixture, last4: fixture === 'visa' ? '4242' : '4444', created_at, revoked_at };
}

export async function listSavedCards(db: Pool, merchant: string, customer: string, limit: number, offset: number) {
  const { rows } = await db.query<Card>(`SELECT * FROM saved_cards WHERE merchant_id = $1 AND customer_id = $2
    ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, customer, limit, offset]);
  return rows.map(publicCard);
}

export function saveCard(db: Pool, merchant: string, customer: string, fixture: Fixture, key: string, actor: Actor, authorize: Authorize) {
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`saved-card:${merchant}:${key}`]);
    const { rows: [existing] } = await client.query<Card>('SELECT * FROM saved_cards WHERE merchant_id = $1 AND request_key = $2', [merchant, key]);
    if (existing) return existing.customer_id === customer && existing.fixture === fixture
      ? { card: publicCard(existing), created: false } : { error: 'conflict' as const };
    if (!(await client.query(`SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2
      AND anonymized_at IS NULL FOR SHARE`, [merchant, customer])).rowCount) {
      return { error: 'missing' as const };
    }
    const { rows: [card] } = await client.query<Card>(`INSERT INTO saved_cards (merchant_id, customer_id, id, fixture, request_key)
      VALUES ($1, $2, $3, $4, $5) RETURNING *`, [merchant, customer, randomUUID(), fixture, key]);
    await audit(client, merchant, actor, 'saved_card.created', card.id);
    await queueEvent(client, merchant, 'saved_card.created', publicCard(card), null);
    return { card: publicCard(card), created: true };
  });
}

export function revokeCard(db: Pool, merchant: string, id: string, actor: Actor, authorize: Authorize) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows: [card] } = await client.query<Card>('SELECT * FROM saved_cards WHERE merchant_id = $1 AND id = $2 FOR UPDATE', [merchant, id]);
    if (!card) return false;
    if (card.revoked_at) return true;
    const { rows: [revoked] } = await client.query<Card>(`UPDATE saved_cards SET revoked_at = clock_timestamp()
      WHERE merchant_id = $1 AND id = $2 RETURNING *`, [merchant, id]);
    await audit(client, merchant, actor, 'saved_card.revoked', id);
    await queueEvent(client, merchant, 'saved_card.revoked', publicCard(revoked), null);
    return true;
  });
}

export async function replacePortalCard(client: PoolClient, merchant: string, customer: string, id: string, fixture: Fixture, actor: Actor) {
  const args = [merchant, customer, id];
  const { rows: [old] } = await client.query<Card>(`SELECT * FROM saved_cards WHERE merchant_id = $1 AND customer_id = $2 AND id = $3
    FOR UPDATE`, args);
  if (!old) return false;
  if (old.revoked_at) return Boolean((await client.query(`SELECT 1 FROM saved_cards
    WHERE merchant_id = $1 AND customer_id = $2 AND replaces_id = $3 AND fixture = $4`, [...args, fixture])).rowCount);
  if (old.fixture === fixture) return true;
  const { rows: [revoked] } = await client.query<Card>(`UPDATE saved_cards SET revoked_at = clock_timestamp()
    WHERE merchant_id = $1 AND customer_id = $2 AND id = $3 RETURNING *`, args);
  const { rows: [replacement] } = await client.query<Card>(`INSERT INTO saved_cards (merchant_id, customer_id, id, fixture, request_key, replaces_id)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`, [merchant, customer, randomUUID(), fixture, randomUUID(), id]);
  await audit(client, merchant, actor, 'saved_card.replaced', replacement.id);
  await queueEvent(client, merchant, 'saved_card.revoked', publicCard(revoked), null);
  await queueEvent(client, merchant, 'saved_card.created', publicCard(replacement), null);
  return true;
}

export function chargeSavedCard(db: Pool, merchant: string, id: string, amount: number, key: string, actor: Actor,
  authorize: Authorize, baseUrl: string, secret: Buffer) {
  return transaction(db, async (client) => {
    await authorize(client);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`saved-card-charge:${merchant}:${key}`]);
    const { rows: [existing] } = await client.query<Charge & { card_id: string }>(`SELECT c.*, r.card_id FROM saved_card_charges r
      JOIN charges c ON c.merchant_id = r.merchant_id AND c.id = r.charge_id
      WHERE r.merchant_id = $1 AND r.request_key = $2`, [merchant, key]);
    if (existing) return existing.card_id === id && existing.amount_cents === amount
      ? { charge: existing, created: false } : { error: 'conflict' as const };
    const { rows: [card] } = await client.query<Card>('SELECT * FROM saved_cards WHERE merchant_id = $1 AND id = $2 FOR SHARE', [merchant, id]);
    if (!card) return { error: 'missing' as const };
    if (card.revoked_at) return { error: 'revoked' as const };
    const charge = await createSandboxBillingCharge(client, baseUrl, merchant, card.customer_id, amount, secret, 'CARD', true);
    await client.query(`INSERT INTO saved_card_charges (merchant_id, card_id, charge_id, request_key)
      VALUES ($1, $2, $3, $4)`, [merchant, id, charge.id, key]);
    await audit(client, merchant, actor, 'saved_card.charged', charge.id);
    return { charge, created: true };
  });
}
