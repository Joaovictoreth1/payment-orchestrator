import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { Pool } from 'pg';

function respond(res: ServerResponse, allowed: boolean, remaining: number, reset: number, limit: number, windowSeconds: number) {
  res.setHeader('RateLimit', `"default";r=${remaining};t=${reset}`);
  res.setHeader('RateLimit-Policy', `"default";q=${limit};w=${windowSeconds}`);
  res.setHeader('RateLimit-Limit', limit);
  res.setHeader('RateLimit-Remaining', remaining);
  res.setHeader('RateLimit-Reset', reset);
  if (!allowed) res.setHeader('Retry-After', reset);
  return allowed;
}

export function databaseLimiter(db: Pool, scope: string, limit: number, windowSeconds = 60) {
  return async (key: string, res: ServerResponse) => {
    const subject = createHash('sha256').update(key).digest('hex');
    const { rows: [result] } = await db.query<{ hits: number | null; reset: number }>(`
      WITH bucket AS (
        SELECT (floor(extract(epoch FROM statement_timestamp()) / $3::int) + 1) * $3::int AS ends
      ), incremented AS (
        INSERT INTO rate_limit_windows (scope, subject, expires_at, hits)
        SELECT $1, $2, to_timestamp(ends), 1 FROM bucket
        ON CONFLICT (scope, subject, expires_at) DO UPDATE SET hits = rate_limit_windows.hits + 1
        WHERE rate_limit_windows.hits < $4 RETURNING hits
      )
      SELECT (SELECT hits FROM incremented), ceil(ends - extract(epoch FROM statement_timestamp()))::int AS reset FROM bucket`,
    [scope, subject, windowSeconds, limit]);
    return respond(res, result.hits !== null, result.hits === null ? 0 : limit - result.hits, result.reset, limit, windowSeconds);
  };
}

export async function pruneRateLimitWindows(db: Pool) {
  await db.query("DELETE FROM rate_limit_windows WHERE expires_at < statement_timestamp() - interval '1 minute'");
}

export function limiter(limit: number, windowSeconds = 60) {
  const entries = new Map<string, number>();
  const overflow = new Uint32Array(4096);
  const salt = randomBytes(32);
  const since = performance.now();
  let window = -1;
  return (key: string, res: ServerResponse) => {
    const now = (performance.now() - since) / 1000;
    const current = Math.floor(now / windowSeconds);
    if (current !== window) {
      entries.clear();
      overflow.fill(0);
      window = current;
    }
    const reset = Math.ceil((current + 1) * windowSeconds - now);
    const tracked = entries.get(key);
    const bucket = tracked === undefined && entries.size >= 20_000
      ? createHmac('sha256', salt).update(key).digest().readUInt32BE() % overflow.length
      : undefined;
    const previous = bucket === undefined ? tracked ?? 0 : overflow[bucket];
    const allowed = previous < limit;
    if (allowed) {
      if (bucket === undefined) entries.set(key, previous + 1);
      else overflow[bucket]++;
    }
    const remaining = allowed ? limit - previous - 1 : 0;
    return respond(res, allowed, remaining, reset, limit, windowSeconds);
  };
}
