import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { startPeriodic } from '@common/periodic';
import { describeError } from '@common/safeError';
import { QaLogRepository } from './qaLogRepository';

const MS_PER_DAY = 86_400_000;

/** Deletes the grading log rows older than `services.qaLog.retentionDays`, once at startup and then every `purgeIntervalMs`. */
@injectable()
class QaLogPurger {
  private stopPurging?: () => void;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(QaLogRepository) private readonly repository: QaLogRepository
  ) {}

  /** Starts purging in the background. Never throws. */
  public start(): void {
    this.stop();
    const purgeIntervalMs = this.config.get('services.qaLog.purgeIntervalMs');
    this.logger.info({ msg: 'qa log purge scheduled', retentionDays: this.config.get('services.qaLog.retentionDays'), purgeIntervalMs });
    this.stopPurging = startPeriodic(async () => this.purge(), purgeIntervalMs, { logger: this.logger, name: 'qa log purge' });
  }

  public stop(): void {
    this.stopPurging?.();
    this.stopPurging = undefined;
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
