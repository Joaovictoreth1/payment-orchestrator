import type { Pool } from 'pg';

export async function revenueAnalytics(db: Pool, merchant: string) {
  const { rows: [row] } = await db.query<{
    mrr_cents: string; active_subscriptions: number; starting_subscriptions: number; churned_subscriptions: number;
    days: { day: string; pix_cents: string; card_cents: string; boleto_cents: string }[];
  }>(`
    WITH span AS (SELECT (now() AT TIME ZONE 'UTC')::date AS today, now() - interval '720 hours' AS churn_start),
    subscriptions_summary AS (
      SELECT count(*) FILTER (WHERE s.status = 'active')::int AS active_subscriptions,
        round(coalesce(sum(
          (p.amount_cents - CASE WHEN s.discount_value IS NULL OR
            (s.discount_periods IS NOT NULL AND s.period_number >= s.discount_periods) THEN 0
            WHEN s.discount_kind = 'percent' THEN p.amount_cents::bigint * s.discount_value / 100
            ELSE least(p.amount_cents, s.discount_value) END)::numeric /
          CASE WHEN p.interval = 'year' THEN 12 ELSE 1 END
        ) FILTER (WHERE p.billing_mode = 'fixed' AND s.status IN ('active', 'past_due')), 0))::text AS mrr_cents,
        count(*) FILTER (WHERE s.created_at <= span.churn_start AND
          (s.canceled_at IS NULL OR s.canceled_at > span.churn_start))::int AS starting_subscriptions,
        count(*) FILTER (WHERE s.created_at <= span.churn_start AND
          s.canceled_at > span.churn_start)::int AS churned_subscriptions
      FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id CROSS JOIN span
      WHERE s.merchant_id = $1
    ), daily AS (
      SELECT (e.created_at AT TIME ZONE 'UTC')::date AS day, c.method, sum(e.amount_cents) AS cents
      FROM balance_entries e JOIN charges c ON c.merchant_id = e.merchant_id AND c.id = e.charge_id CROSS JOIN span
      WHERE e.merchant_id = $1 AND e.kind IN ('capture','refund')
        AND e.created_at >= ((span.today - 29)::timestamp AT TIME ZONE 'UTC')
      GROUP BY 1, 2
    ), totals AS (
      SELECT span.today - n AS day,
        coalesce(sum(d.cents) FILTER (WHERE d.method = 'PIX'), 0)::text AS pix_cents,
        coalesce(sum(d.cents) FILTER (WHERE d.method = 'CARD'), 0)::text AS card_cents,
        coalesce(sum(d.cents) FILTER (WHERE d.method = 'BOLETO'), 0)::text AS boleto_cents
      FROM span CROSS JOIN generate_series(0, 29) n LEFT JOIN daily d ON d.day = span.today - n
      GROUP BY 1
    )
    SELECT subscriptions_summary.*, (SELECT jsonb_agg(to_jsonb(totals) ORDER BY day) FROM totals) AS days
    FROM subscriptions_summary`, [merchant]);
  return { ...row, churn_rate: row.starting_subscriptions ? row.churned_subscriptions / row.starting_subscriptions : null };
}
