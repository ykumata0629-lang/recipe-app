export type RateLimitResult = { ok: true } | { ok: false; code: 'rate_limited' };

/**
 * In-memory limiter for a single process.
 * This is best-effort and per-instance only. It is NOT a global limit:
 * each Node process and each serverless isolate has its own map, and a
 * restart clears it. A durable per-user limit needs an external store
 * (for example Upstash Redis from the Vercel Marketplace free plan).
 * That store is not created or called here.
 */
export function createRateLimiter(options: { limit: number; windowMs: number }) {
  const hits = new Map<string, number[]>();

  return {
    reset(): void {
      hits.clear();
    },
    /** True when the key is at the limit. Does not record a hit. */
    isLimited(key: string, now: number): boolean {
      const windowStart = now - options.windowMs;
      const recent = (hits.get(key) ?? []).filter((at) => at > windowStart);
      if (recent.length === 0) hits.delete(key);
      else hits.set(key, recent);
      return recent.length >= options.limit;
    },
    check(key: string, now: number): RateLimitResult {
      const windowStart = now - options.windowMs;
      const recent = (hits.get(key) ?? []).filter((at) => at > windowStart);
      if (recent.length >= options.limit) {
        hits.set(key, recent);
        return { ok: false, code: 'rate_limited' };
      }
      recent.push(now);
      hits.set(key, recent);
      return { ok: true };
    },
  };
}
