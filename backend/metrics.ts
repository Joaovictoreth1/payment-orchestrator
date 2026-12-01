import { createHash, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

const buckets = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const digest = (value: string) => createHash('sha256').update(value).digest();

export function authorizedMetric(token: string | undefined, header: string | undefined) {
  return Boolean(token && header && timingSafeEqual(digest('Bearer ' + token), digest(header)));
}

export function createMetrics() {
  const statuses = new Map<number, number>();
  const counts = buckets.map(() => 0);
  let count = 0;
  let sum = 0;
  let lastTick = Date.now();
  return {
    observe(status: number, seconds: number) {
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
      for (const [i, bucket] of buckets.entries()) if (seconds <= bucket) counts[i]++;
      count++;
      sum += seconds;
    },
    tick() { lastTick = Date.now(); },
    async format(db: Pool) {
      const { rows } = await db.query<{ metric: string; outcome: string; value: string }>(
        'SELECT metric, outcome, value FROM operation_counts ORDER BY metric, outcome');
      return [
        '# TYPE payment_http_requests_total counter',
        ...[...statuses].map(([status, value]) => `payment_http_requests_total{status="${status}"} ${value}`),
        '# TYPE payment_http_request_duration_seconds histogram',
        ...buckets.map((bucket, i) => `payment_http_request_duration_seconds_bucket{le="${bucket}"} ${counts[i]}`),
        `payment_http_request_duration_seconds_bucket{le="+Inf"} ${count}`,
        `payment_http_request_duration_seconds_count ${count}`,
        `payment_http_request_duration_seconds_sum ${sum}`,
        '# TYPE payment_charge_status_total counter',
        ...rows.filter(({ metric }) => metric === 'charges').map(({ outcome, value }) => `payment_charge_status_total{status="${outcome}"} ${value}`),
        '# TYPE payment_webhook_delivery_total counter',
        ...rows.filter(({ metric }) => metric === 'webhook_deliveries').map(({ outcome, value }) => `payment_webhook_delivery_total{outcome="${outcome}"} ${value}`),
        '# TYPE payment_worker_lag_seconds gauge',
        `payment_worker_lag_seconds ${Math.max(0, (Date.now() - lastTick) / 1000)}`,
        '',
      ].join('\n');
    },
  };
}
