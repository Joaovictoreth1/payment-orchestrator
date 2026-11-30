import type { PoolClient } from 'pg';

export async function recordEvent(client: PoolClient, merchant: string, charge: string, type: string, data = {}) {
  await client.query('INSERT INTO charge_events (merchant_id, charge_id, type, data) VALUES ($1, $2, $3, $4)',
    [merchant, charge, type, JSON.stringify(data)]);
}
