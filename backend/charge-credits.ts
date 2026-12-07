import type { PoolClient } from 'pg';

export async function allocateChargeCredits(client: PoolClient, merchant: string, customer: string, gross: number) {
  await client.query('SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2 FOR NO KEY UPDATE', [merchant, customer]);
  const { rows } = await client.query<{ id: string; remaining_cents: number }>(`
    SELECT id, remaining_cents FROM credit_notes WHERE merchant_id = $1 AND customer_id = $2 AND remaining_cents > 0
    ORDER BY created_at, id FOR UPDATE`, [merchant, customer]);
  let due = gross;
  const allocations = [];
  for (const { id, remaining_cents } of rows) {
    if (!due) break;
    const amount = Math.min(due, remaining_cents);
    allocations.push({ id, amount });
    due -= amount;
  }
  return { due, allocations };
}

export async function reserveChargeCredits(client: PoolClient, merchant: string, charge: string,
  allocations: { id: string; amount: number }[]) {
  for (const { id, amount } of allocations) {
    await client.query('UPDATE credit_notes SET remaining_cents = remaining_cents - $3 WHERE merchant_id = $1 AND id = $2',
      [merchant, id, amount]);
    await client.query(`INSERT INTO charge_credit_applications (merchant_id, charge_id, credit_note_id, amount_cents)
      VALUES ($1, $2, $3, $4)`, [merchant, charge, id, amount]);
  }
}
