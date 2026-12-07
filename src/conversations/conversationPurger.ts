import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { describeError } from '@common/safeError';
import { ConversationRepository } from './conversationRepository';

const MS_PER_HOUR = 3_600_000;

/** Deletes the conversations that expired (no activity for `services.conversations.ttlHours`), once at startup and then every `purgeIntervalMs`. */
@injectable()
class ConversationPurger {
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(ConversationRepository) private readonly repository: ConversationRepository
  ) {}

  /** Starts purging in the background. Never throws. */
  public start(): void {
    this.stopped = false;
    const purgeIntervalMs = this.config.get('services.conversations.purgeIntervalMs');
    const tick = (): void => {
      void this.purge().finally(() => {
        if (!this.stopped) {
          this.timer = setTimeout(tick, purgeIntervalMs);
          // a pending purge must not keep the process alive on shutdown
          this.timer.unref();
        }
      });
    };
    this.logger.info({ msg: 'conversation purge scheduled', ttlHours: this.config.get('services.conversations.ttlHours'), purgeIntervalMs });
    tick();
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** One purge run; returns how many conversations it deleted (0 when it failed: the next run tries again). */
  public async purge(now: Date = new Date()): Promise<number> {
    const ttlHours = this.config.get('services.conversations.ttlHours');
    try {
      const deleted = await this.repository.deleteInactiveBefore(new Date(now.getTime() - ttlHours * MS_PER_HOUR));
      if (deleted > 0) {
        this.logger.info({ msg: 'expired conversations deleted', deleted, ttlHours });
      }
      return deleted;
    } catch (error) {
      this.logger.error({ msg: 'conversation purge failed', err: describeError(error) });
      return 0;
    }
  }
}

export { ConversationPurger };
