import type { Pool } from 'pg';

type Row = {
  source: 'fixed_subscription' | 'metered_subscription' | 'plan_adjustment' | 'invoice';
  currency: 'BRL';
  total_cents: string;
  recognized_cents: string;
  deferred_cents: string;
};

export async function revenueRecognition(db: Pool, merchant: string) {
  const { rows: [report] } = await db.query<{ as_of: Date; rows: Row[] }>(`
    WITH clock AS (SELECT sandbox_billing_now($1) AS as_of),
    sources AS (
      SELECT CASE WHEN p.usage_quantity IS NULL THEN 'fixed_subscription' ELSE 'metered_subscription' END AS source,
        p.period_start AS start_at, p.period_end AS end_at, p.charge_id, NULL::integer AS credit
      FROM subscription_periods p WHERE p.merchant_id = $1
      UNION ALL
      SELECT 'plan_adjustment', effective_at, period_end, charge_id, CASE WHEN adjustment_cents < 0 THEN adjustment_cents END
      FROM subscription_plan_changes WHERE merchant_id = $1 AND adjustment_cents <> 0
    ), billed AS (
      SELECT COALESCE(s.source, CASE WHEN m.charge_id IS NULL THEN 'invoice' ELSE 'metered_subscription' END) AS source,
        COALESCE(s.start_at, m.period_start, clock.as_of) AS start_at,
        COALESCE(s.end_at, m.period_end, clock.as_of) AS end_at,
        i.amount_cents::numeric + GREATEST(c.credit_cents, COALESCE(q.credit_cents, 0)) - c.refunded_cents AS total
      FROM invoices i JOIN charges c ON (c.merchant_id, c.id) = (i.merchant_id, i.charge_id)
      LEFT JOIN sources s ON s.charge_id = i.charge_id
      LEFT JOIN metered_invoice_details m ON (m.merchant_id, m.charge_id) = (i.merchant_id, i.charge_id)
      LEFT JOIN billing_quotes q ON (q.merchant_id, q.charge_id) = (i.merchant_id, i.charge_id)
      CROSS JOIN clock
      WHERE i.merchant_id = $1 AND c.provider = 'sandbox'
      UNION ALL
      SELECT source, start_at, end_at, credit FROM sources CROSS JOIN clock WHERE credit IS NOT NULL AND start_at <= as_of
    ), recognized AS (
      SELECT source, total, CASE
        WHEN as_of >= end_at THEN total
        WHEN source = 'metered_subscription' THEN 0
        WHEN as_of <= start_at THEN 0
        ELSE trunc(total * extract(epoch FROM as_of - start_at) / extract(epoch FROM end_at - start_at))
        END AS earned
      FROM billed CROSS JOIN clock
    ), summary AS (
      SELECT source, 'BRL' AS currency, sum(total)::text AS total_cents,
        sum(earned)::text AS recognized_cents, sum(total - earned)::text AS deferred_cents
      FROM recognized GROUP BY source
    )
    SELECT as_of, (SELECT COALESCE(jsonb_agg(to_jsonb(summary) ORDER BY source), '[]') FROM summary) AS rows
    FROM clock`, [merchant]);
  return report;
}

export function recognitionCsv({ as_of, rows }: Awaited<ReturnType<typeof revenueRecognition>>) {
  return ['as_of,source,currency,total_cents,recognized_cents,deferred_cents',
    ...rows.map((row) => [as_of.toISOString(), row.source, row.currency, row.total_cents, row.recognized_cents, row.deferred_cents].join(',')),
    ''].join('\r\n');
}
