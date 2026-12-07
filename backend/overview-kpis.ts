import type { Pool } from 'pg';

const dayMs = 86_400_000;
const dateText = (time: number) => new Date(time).toISOString().slice(0, 10);
const dateValue = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && dateText(time) === value ? time : NaN;
};

export function comparisonRange(params: URLSearchParams, now = Date.now()) {
  const from = params.getAll('from');
  const to = params.getAll('to');
  const today = Math.floor(now / dayMs) * dayMs;
  const custom = from.length > 0 || to.length > 0;
  if (custom && (from.length !== 1 || to.length !== 1)) return;
  const start = custom ? dateValue(from[0]) : today - 29 * dayMs;
  const end = custom ? dateValue(to[0]) : today;
  const days = (end - start) / dayMs + 1;
  const previous = start - days * dayMs;
  if (!Number.isFinite(days) || days < 1 || days > 366 || previous < Date.UTC(1_000, 0, 1) || end > today) return;
  return { start, end, previous };
}

type Totals = { approved: number; declined: number; open: number; expired: number; volume_cents: string };
const empty: Totals = { approved: 0, declined: 0, open: 0, expired: 0, volume_cents: '0' };

export async function overviewKpis(db: Pool, merchant: string, { start, end, previous }: NonNullable<ReturnType<typeof comparisonRange>>) {
  const { rows } = await db.query<Totals & { current_period: boolean }>(`
    SELECT created_at >= $2::timestamptz AS current_period,
      count(*) FILTER (WHERE status IN ('approved','partially_refunded','refunded'))::int AS approved,
      count(*) FILTER (WHERE status = 'declined')::int AS declined,
      count(*) FILTER (WHERE status IN ('processing','pending','unknown','requires_review'))::int AS open,
      count(*) FILTER (WHERE status = 'expired')::int AS expired,
      COALESCE(sum(amount_cents) FILTER (WHERE status IN ('approved','partially_refunded','refunded')),0)::text AS volume_cents
    FROM charges WHERE merchant_id = $1 AND created_at >= $3::timestamptz AND created_at < $4::timestamptz
    GROUP BY 1`, [merchant, new Date(start), new Date(previous), new Date(end + dayMs)]);
  const totals = (current: boolean) => {
    const row = rows.find(({ current_period }) => current_period === current);
    if (!row) return empty;
    const { approved, declined, open, expired, volume_cents } = row;
    return { approved, declined, open, expired, volume_cents };
  };
  return {
    current: { from: dateText(start), to: dateText(end), ...totals(true) },
    previous: { from: dateText(previous), to: dateText(start - dayMs), ...totals(false) },
  };
}
