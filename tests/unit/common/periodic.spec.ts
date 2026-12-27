import type { Logger } from '@map-colonies/js-logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPeriodic } from '@common/periodic';

const INTERVAL_MS = 1000;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('startPeriodic', () => {
  const logger = { error: vi.fn() } as unknown as Logger & { error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.useFakeTimers();
    logger.error.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should run at once, then the interval after each run has settled, never overlapping', async () => {
    let run = deferred();
    const task = vi.fn(async () => run.promise);
    const stop = startPeriodic(task, INTERVAL_MS, { logger, name: 'test task' });

    expect(task).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(task).toHaveBeenCalledTimes(1);

    const first = run;
    run = deferred();
    first.resolve();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);

    expect(task).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);

    expect(task).toHaveBeenCalledTimes(2);

    stop();
  });

  it('should not keep the process alive while waiting for the next run', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const stop = startPeriodic(async () => Promise.resolve(), INTERVAL_MS, { logger, name: 'test task' });
    await vi.advanceTimersByTimeAsync(0);

    const timer = setTimeoutSpy.mock.results[0]?.value as NodeJS.Timeout;

    expect(timer.hasRef()).toBe(false);

    stop();
    setTimeoutSpy.mockRestore();
  });

  it('should log a rejected run without its message and keep going', async () => {
    const task = vi.fn(async () => Promise.reject(new Error('secret row content')));
    const stop = startPeriodic(task, INTERVAL_MS, { logger, name: 'test task' });
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(task).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error.mock.calls[0]?.[0]).toMatchObject({ msg: 'test task failed', err: { name: 'Error' } });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret row content');

    stop();
  });

  it('should start no run after stop, also when stopped while a run is in progress', async () => {
    const run = deferred();
    const task = vi.fn(async () => run.promise);
    const stop = startPeriodic(task, INTERVAL_MS, { logger, name: 'test task' });

    stop();
    run.resolve();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(task).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('should clear the pending timer on stop', async () => {
    const task = vi.fn(async () => Promise.resolve());
    const stop = startPeriodic(task, INTERVAL_MS, { logger, name: 'test task' });
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(1);

    stop();

    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(task).toHaveBeenCalledTimes(1);
  });
});
