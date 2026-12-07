import { describe, it, expect } from 'vitest';
import { IpRateLimiter, MAX_TRACKED_CLIENTS } from '@src/limits/ipRateLimiter';
import { ConcurrencyLimiter } from '@src/limits/concurrencyLimiter';

function fakeClock(start = Date.UTC(2026, 0, 1)): { now: () => Date; advance: (ms: number) => void } {
  let time = start;
  return { now: () => new Date(time), advance: (ms) => (time += ms) };
}

describe('IpRateLimiter', () => {
  it('should allow up to maxRequests per window and then refuse with the time left', () => {
    const clock = fakeClock();
    const limiter = new IpRateLimiter({ windowMs: 60_000, maxRequests: 3 }, clock);

    expect([1, 2, 3].map(() => limiter.hit('a').allowed)).toEqual([true, true, true]);

    clock.advance(20_000);

    expect(limiter.hit('a')).toEqual({ allowed: false, retryAfterSeconds: 40 });
  });

  it('should count clients separately', () => {
    const limiter = new IpRateLimiter({ windowMs: 60_000, maxRequests: 1 }, fakeClock());

    expect(limiter.hit('a').allowed).toBe(true);
    expect(limiter.hit('a').allowed).toBe(false);
    expect(limiter.hit('b').allowed).toBe(true);
  });

  it('should start a new window when the old one ends, and rejected requests do not extend it', () => {
    const clock = fakeClock();
    const limiter = new IpRateLimiter({ windowMs: 60_000, maxRequests: 1 }, clock);
    limiter.hit('a');
    clock.advance(59_000);

    expect(limiter.hit('a').allowed).toBe(false);

    clock.advance(1_000);

    expect(limiter.hit('a').allowed).toBe(true);
  });

  it('should report at least one second to wait', () => {
    const clock = fakeClock();
    const limiter = new IpRateLimiter({ windowMs: 1_000, maxRequests: 1 }, clock);
    limiter.hit('a');
    clock.advance(999);

    expect(limiter.hit('a').retryAfterSeconds).toBe(1);
  });

  it('should bound its memory when many addresses show up', () => {
    const clock = fakeClock();
    const limiter = new IpRateLimiter({ windowMs: 60_000, maxRequests: 1 }, clock);
    for (let i = 0; i < MAX_TRACKED_CLIENTS + 50; i++) {
      limiter.hit(`client-${i}`);
    }

    expect((limiter as unknown as { windows: Map<string, unknown> }).windows.size).toBeLessThanOrEqual(MAX_TRACKED_CLIENTS);
  });

  it('should drop the oldest window first, not a client whose window was just renewed', () => {
    const clock = fakeClock();
    const limiter = new IpRateLimiter({ windowMs: 60_000, maxRequests: 1 }, clock);
    limiter.hit('renewed');
    limiter.hit('stale');
    clock.advance(61_000);
    limiter.hit('renewed');
    for (let i = 0; i < MAX_TRACKED_CLIENTS - 1; i++) {
      limiter.hit(`client-${i}`);
    }

    expect(limiter.hit('renewed').allowed).toBe(false);
    expect((limiter as unknown as { windows: Map<string, unknown> }).windows.has('stale')).toBe(false);
  });
});

describe('ConcurrencyLimiter', () => {
  it('should hand out at most max slots and take them back on release', () => {
    const limiter = new ConcurrencyLimiter(2);
    const first = limiter.tryAcquire();
    const second = limiter.tryAcquire();

    expect(limiter.tryAcquire()).toBeUndefined();
    expect(limiter.inFlight).toBe(2);

    first?.();

    expect(limiter.tryAcquire()).toBeDefined();
    expect(second).toBeDefined();
  });

  it('should ignore a second release of the same slot', () => {
    const limiter = new ConcurrencyLimiter(1);
    const release = limiter.tryAcquire();
    release?.();
    release?.();
    const next = limiter.tryAcquire();

    expect(next).toBeDefined();
    expect(limiter.tryAcquire()).toBeUndefined();
  });
});
