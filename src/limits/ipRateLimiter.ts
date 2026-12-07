import type { Clock } from './tokens';

const MS_PER_SECOND = 1000;
/** Bounds the memory of an attacker rotating addresses: the oldest windows (expired ones first) are dropped above this. */
const MAX_TRACKED_CLIENTS = 10_000;

interface IpRateLimiterOptions {
  windowMs: number;
  maxRequests: number;
}

interface RateLimitDecision {
  allowed: boolean;
  /** Seconds until the client's window ends, at least 1. */
  retryAfterSeconds: number;
}

interface Window {
  startedAt: number;
  count: number;
}

/**
 * A fixed window counter per client key, in memory: with several replicas each one counts on its own, so the effective limit
 * is up to replicas times `maxRequests` (the daily budget and the Postgres counter are what hold globally). Rejected requests
 * count too, but never extend the window.
 */
class IpRateLimiter {
  private readonly windows = new Map<string, Window>();

  public constructor(
    private readonly options: IpRateLimiterOptions,
    private readonly clock: Clock
  ) {}

  public hit(key: string): RateLimitDecision {
    const now = this.clock.now().getTime();
    let window = this.windows.get(key);
    if (window === undefined || now - window.startedAt >= this.options.windowMs) {
      // delete first: re-setting an existing key keeps its old place, and the map must stay ordered by window start
      this.windows.delete(key);
      this.makeRoom();
      window = { startedAt: now, count: 0 };
      this.windows.set(key, window);
    }
    window.count++;
    return {
      allowed: window.count <= this.options.maxRequests,
      retryAfterSeconds: Math.max(1, Math.ceil((window.startedAt + this.options.windowMs - now) / MS_PER_SECOND)),
    };
  }

  private makeRoom(): void {
    // the map is ordered by window start, so the front is the oldest window (expired ones first): no scan needed
    for (const key of this.windows.keys()) {
      if (this.windows.size < MAX_TRACKED_CLIENTS) {
        break;
      }
      this.windows.delete(key);
    }
  }
}

export { IpRateLimiter, MAX_TRACKED_CLIENTS };
export type { IpRateLimiterOptions, RateLimitDecision };
