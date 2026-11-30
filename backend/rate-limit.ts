import type { ServerResponse } from 'node:http';

export function limiter(limit: number, windowSeconds = 60) {
  const entries = new Map<string, number>();
  const since = performance.now();
  let window = -1;
  return (key: string, res: ServerResponse) => {
    const now = (performance.now() - since) / 1000;
    const current = Math.floor(now / windowSeconds);
    if (current !== window) {
      entries.clear();
      window = current;
    }
    const reset = Math.ceil((current + 1) * windowSeconds - now);
    const previous = entries.get(key) ?? 0;
    const allowed = previous < limit && (previous > 0 || entries.size < 20_000);
    if (allowed) entries.set(key, previous + 1);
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
