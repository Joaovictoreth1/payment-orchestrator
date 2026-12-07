import type { Pool } from 'pg';
import { transaction } from './db.ts';
import { isMailbox, queueMail } from './email.ts';
import { riskOperator } from './risk.ts';
import { audit, type Actor } from './teams.ts';

export type ReportCadence = 'weekly' | 'monthly';

export async function reportSettings(db: Pool, merchant: string) {
  return (await db.query<{ cadence: ReportCadence; next_at: Date }>(
    'SELECT cadence, next_at FROM merchant_reports WHERE merchant_id = $1', [merchant])).rows[0] ?? { cadence: null, next_at: null };
}

export async function saveReportSettings(db: Pool, merchant: string, actor: Actor, cadence: ReportCadence | null) {
  return transaction(db, async (client) => {
    if (!await riskOperator(client, merchant, actor)) return false;
    if (cadence === null) await client.query('DELETE FROM merchant_reports WHERE merchant_id = $1', [merchant]);
    else await client.query(`
      INSERT INTO merchant_reports (merchant_id, cadence, next_at) VALUES ($1, $2,
        (date_trunc(CASE WHEN $2 = 'weekly' THEN 'week' ELSE 'month' END, now() AT TIME ZONE 'UTC') +
          CASE WHEN $2 = 'weekly' THEN interval '1 week' ELSE interval '1 month' END) AT TIME ZONE 'UTC')
      ON CONFLICT (merchant_id) DO UPDATE SET cadence = excluded.cadence, next_at = excluded.next_at
      WHERE merchant_reports.cadence <> excluded.cadence`, [merchant, cadence]);
    await audit(client, merchant, actor, 'reports.schedule_updated', merchant);
    return true;
  });
}

export async function queueScheduledReport(db: Pool, key: Buffer) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ merchant_id: string; cadence: ReportCadence; starts: Date; ends: Date; email: string }>(`
      SELECT r.merchant_id, r.cadence, m.email, r.next_at AS ends,
        ((r.next_at AT TIME ZONE 'UTC') - CASE WHEN r.cadence = 'weekly' THEN interval '1 week' ELSE interval '1 month' END)
          AT TIME ZONE 'UTC' AS starts
      FROM merchant_reports r JOIN merchants m ON m.id = r.merchant_id WHERE r.next_at <= now()
      ORDER BY r.next_at, r.merchant_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`);
    if (!job) return false;
    if (isMailbox(job.email)) {
      const { rows: statement } = await client.query<{ kind: string; count: string; cents: string; currency: string }>(`
        SELECT kind, currency, count(*) AS count, sum(COALESCE(settlement_cents, amount_cents))::text AS cents FROM balance_entries
        WHERE merchant_id = $1 AND created_at >= $2 AND created_at < $3 GROUP BY kind, currency ORDER BY kind, currency`, [job.merchant_id, job.starts, job.ends]);
      const { rows: revenue } = await client.query<{ method: string; cents: string }>(`
        SELECT c.method, sum(e.amount_cents)::text AS cents
        FROM balance_entries e JOIN charges c ON c.merchant_id = e.merchant_id AND c.id = e.charge_id
        WHERE e.merchant_id = $1 AND e.created_at >= $2 AND e.created_at < $3 AND e.kind IN ('capture','refund')
        GROUP BY c.method ORDER BY c.method`, [job.merchant_id, job.starts, job.ends]);
      const starts = job.starts.toISOString().slice(0, 10);
      const ends = job.ends.toISOString().slice(0, 10);
      await queueMail(client, key, job.merchant_id, `report:${job.merchant_id}:${job.cadence}:${ends}`, {
        to: job.email, subject: 'Extrato e receita sandbox · Orquestrador',
        text: [`Período UTC: ${starts} até ${ends} (exclusive). Sem dinheiro real.`, '', 'Extrato (lançamentos · unidades mínimas):',
          ...statement.map(({ kind, count, cents, currency }) => `${kind}: ${count} · ${cents} ${currency}`),
          ...(statement.length ? [] : ['Sem lançamentos.']), '', 'Receita líquida de reembolsos (centavos BRL):',
          ...revenue.map(({ method, cents }) => `${method}: ${cents}`), ...(revenue.length ? [] : ['Sem receita.'])].join('\n'),
      });
    }
    await client.query(`UPDATE merchant_reports SET next_at = ((next_at AT TIME ZONE 'UTC')
      + CASE WHEN cadence = 'weekly' THEN interval '1 week' ELSE interval '1 month' END) AT TIME ZONE 'UTC'
      WHERE merchant_id = $1`, [job.merchant_id]);
    return true;
  });
}
