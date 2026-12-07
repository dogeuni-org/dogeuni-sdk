export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly nowMs: () => number;
  private readonly hits = new Map<string, number[]>();

  constructor(options?: { maxRequests?: number; windowMs?: number; nowMs?: () => number }) {
    this.maxRequests = options?.maxRequests ?? 20;
    this.windowMs = options?.windowMs ?? 60_000;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  check(key: string): RateLimitResult {
    const now = this.nowMs();
    const cutoff = now - this.windowMs;
    const existing = this.hits.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      this.hits.set(key, active);
      const oldest = active[0];
      const retryAfterMs = Math.max(1_000, oldest + this.windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }

    active.push(now);
    this.hits.set(key, active);

    // Opportunistic cleanup to keep memory bounded
    if (this.hits.size > 10_000) {
      for (const [k, timestamps] of this.hits.entries()) {
        const kept = timestamps.filter((ts) => ts > cutoff);
        if (kept.length === 0) {
          this.hits.delete(k);
        } else {
          this.hits.set(k, kept);
        }
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSec: 0,
    };
  }

  reset(): void {
    this.hits.clear();
  }
}
