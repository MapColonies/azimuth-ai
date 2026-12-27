import type { Logger } from '@map-colonies/js-logger';
import { describeError } from './safeError';

interface PeriodicOptions {
  logger: Logger;
  /** Names the task in the log line of a run that rejected, e.g. `qa log purge`. */
  name: string;
}

/**
 * Runs `task` now, then `intervalMs` after each run has settled, so runs never overlap. A rejected run is logged and the next one
 * still comes. Never throws.
 * @returns stops the loop: no run starts after it, a run in progress finishes
 */
function startPeriodic(task: () => Promise<unknown>, intervalMs: number, { logger, name }: PeriodicOptions): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = (): void => {
    void task()
      .catch((error: unknown) => {
        logger.error({ msg: `${name} failed`, err: describeError(error) });
      })
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(tick, intervalMs);
          // a pending run must not keep the process alive on shutdown
          timer.unref();
        }
      });
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export { startPeriodic };
export type { PeriodicOptions };
