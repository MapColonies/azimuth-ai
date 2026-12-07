import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { describeError } from '@common/safeError';
import { QaLogRepository } from './qaLogRepository';

const MS_PER_DAY = 86_400_000;

/** Deletes the grading log rows older than `services.qaLog.retentionDays`, once at startup and then every `purgeIntervalMs`. */
@injectable()
class QaLogPurger {
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(QaLogRepository) private readonly repository: QaLogRepository
  ) {}

  /** Starts purging in the background. Never throws. */
  public start(): void {
    this.stopped = false;
    const purgeIntervalMs = this.config.get('services.qaLog.purgeIntervalMs');
    const tick = (): void => {
      void this.purge().finally(() => {
        if (!this.stopped) {
          this.timer = setTimeout(tick, purgeIntervalMs);
          // a pending purge must not keep the process alive on shutdown
          this.timer.unref();
        }
      });
    };
    this.logger.info({ msg: 'qa log purge scheduled', retentionDays: this.config.get('services.qaLog.retentionDays'), purgeIntervalMs });
    tick();
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** One purge run; returns how many rows it deleted (0 when it failed: the next run tries again). */
  public async purge(now: Date = new Date()): Promise<number> {
    const retentionDays = this.config.get('services.qaLog.retentionDays');
    try {
      const deleted = await this.repository.deleteFinishedBefore(new Date(now.getTime() - retentionDays * MS_PER_DAY));
      if (deleted > 0) {
        this.logger.info({ msg: 'qa log rows past retention deleted', deleted, retentionDays });
      }
      return deleted;
    } catch (error) {
      this.logger.error({ msg: 'qa log purge failed', err: describeError(error) });
      return 0;
    }
  }
}

export { QaLogPurger };
