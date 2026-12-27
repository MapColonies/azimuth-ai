import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { AnswerRequestError } from '@src/answering/events';
import { BudgetService } from '@src/budget/budgetService';
import { ConcurrencyLimiter } from './concurrencyLimiter';
import { LimitsMetrics } from './limitsMetrics';

/** Held while a question is being answered; `release` gives the concurrency slot back (safe to call more than once). */
interface Admission {
  release: () => void;
}

/**
 * The limits every adapter shares, applied by `AnswerService.answer` before anything else happens: the question-size limit, the
 * daily token budget and the in-process concurrency limit. The per client IP limit is not here: the IP only exists on the HTTP
 * request, see `ipRateLimitMiddleware`.
 */
@injectable()
class AnswerGuard {
  private readonly maxQuestionChars: number;
  private readonly concurrencyRetryAfterSeconds: number;
  private readonly concurrency: ConcurrencyLimiter;

  public constructor(
    @inject(SERVICES.CONFIG) config: ConfigType,
    @inject(BudgetService) private readonly budget: BudgetService,
    @inject(LimitsMetrics) private readonly metrics: LimitsMetrics
  ) {
    this.maxQuestionChars = config.get('services.limits.maxQuestionChars');
    this.concurrencyRetryAfterSeconds = config.get('services.limits.concurrencyRetryAfterSeconds');
    this.concurrency = new ConcurrencyLimiter(config.get('services.limits.maxConcurrentRequests'));
  }

  /**
   * @throws AnswerRequestError `question_too_long`, `budget_exhausted` or `rate_limited` (the concurrency limit), with the seconds to wait
   * for the last two
   */
  public async admit(message: string): Promise<Admission> {
    if (message.length > this.maxQuestionChars) {
      this.metrics.reject('question_size');
      throw new AnswerRequestError('question_too_long', `the question is longer than ${this.maxQuestionChars} characters`);
    }
    try {
      await this.budget.assertAvailable();
    } catch (error) {
      if (error instanceof AnswerRequestError) {
        this.metrics.reject('budget');
      }
      throw error;
    }
    // acquired last and synchronously: no await between taking the slot and handing it to the caller
    const release = this.concurrency.tryAcquire();
    if (release === undefined) {
      this.metrics.reject('concurrency');
      throw new AnswerRequestError(
        'rate_limited',
        'too many questions are being answered right now, try again shortly',
        this.concurrencyRetryAfterSeconds
      );
    }
    return { release };
  }
}

export { AnswerGuard };
export type { Admission };
