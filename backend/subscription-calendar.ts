export const heldCancellationDue = `
  s.cancel_requested_at IS NOT NULL AND EXISTS (
    SELECT 1
    FROM (SELECT s.billing_anchor AT TIME ZONE 'UTC' AS anchor,
      s.cancel_requested_at AT TIME ZONE 'UTC' AS requested,
      CASE p.interval WHEN 'year' THEN interval '1 year' ELSE interval '1 month' END AS cadence) calendar
    CROSS JOIN LATERAL (
      SELECT age(date_trunc(p.interval, requested), date_trunc(p.interval, anchor)) AS elapsed
    ) periods
    WHERE CASE WHEN anchor + elapsed >= requested THEN anchor + elapsed
      ELSE anchor + (elapsed + cadence) END <= sandbox_billing_now(s.merchant_id) AT TIME ZONE 'UTC'
  )
`;
