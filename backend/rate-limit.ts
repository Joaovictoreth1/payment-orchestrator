import { createHmac, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';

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
    res.setHeader('RateLimit', `"default";r=${remaining};t=${reset}`);
    res.setHeader('RateLimit-Policy', `"default";q=${limit};w=${windowSeconds}`);
    res.setHeader('RateLimit-Limit', limit);
    res.setHeader('RateLimit-Remaining', remaining);
    res.setHeader('RateLimit-Reset', reset);
    if (!allowed) res.setHeader('Retry-After', reset);
    return allowed;
  };
}
