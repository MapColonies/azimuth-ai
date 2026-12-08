import type { Logger } from '@map-colonies/js-logger';
import { Gauge, type Registry } from 'prom-client';
import type { Pool } from 'pg';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { AnswerRequestError } from '@src/answering/events';
import { LIMITS_SERVICES, type Clock } from '@src/limits/tokens';

const MS_PER_SECOND = 1000;

/** The tokens one LLM call used. */
interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  /** The provider did not report the usage; the numbers are an estimate from the text sizes. */
  estimated?: boolean;
}

/** Where LLM usage is counted. The chat model decorator only depends on this. */
interface UsageRecorder {
  record: (usage: LlmUsage) => Promise<void>;
}

interface BudgetStatus {
  /** The UTC day the numbers are for, `YYYY-MM-DD`. */
  day: string;
  /** Prompt plus completion tokens used so far today, by every replica and adapter. */
  used: number;
  limit: number;
  remaining: number;
  /** LLM calls counted so far today. */
  calls: number;
  /** 0 when there is no request cap. */
  requestCap: number;
  /** The token budget or the request cap is used up. */
  exhausted: boolean;
  /** The next UTC midnight, when the budget starts again. */
  resetsAt: Date;
  /** Whole seconds until `resetsAt`, at least 1 (the Retry-After of a 429). */
  retryAfterSeconds: number;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 'YYYY-MM-DD'.length);
}

function nextUtcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
}

/**
 * The one daily token budget (prompt + completion of every LLM call, rewrite included) and the optional daily request cap (LLM
 * calls), kept in Postgres (`llm_budget_usage`, one
 * row per UTC day) so every replica and every adapter draws on the same counter.
 *
 * Policy: the budget is checked once, before a question is answered (`assertAvailable`). It is not a hard cap: a request already
 * answering when the budget runs out is finished, never cut off, and concurrent requests admitted just before the last tokens were
 * spent can overshoot it, by at most (concurrency limit x the tokens of one admission, up to two calls when a rewrite runs) per replica. Counting itself is exact: `record` is an
 * atomic increment.
 */
@injectable()
class BudgetService implements UsageRecorder {
  private readonly limit: number;
  private readonly requestCap: number;

  public constructor(
    @inject(SERVICES.CONFIG) config: ConfigType,
    @inject(SERVICES.PG_POOL) private readonly pool: Pool,
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.METRICS) registry: Registry,
    @inject(LIMITS_SERVICES.CLOCK) private readonly clock: Clock
  ) {
    this.limit = config.get('services.limits.dailyTokenBudget');
    this.requestCap = config.get('services.limits.dailyRequestCap');
    this.registerMetrics(registry);
  }

  /** The state of today's budget, read from the database. */
  public async getStatus(): Promise<BudgetStatus> {
    const now = this.clock.now();
    const day = utcDay(now);
    const { rows } = await this.pool.query<{ used: string; calls: string }>(
      'SELECT (prompt_tokens + completion_tokens)::text AS used, calls::text AS calls FROM llm_budget_usage WHERE day = $1::date',
      [day]
    );
    const used = Number(rows[0]?.used ?? 0);
    const calls = Number(rows[0]?.calls ?? 0);
    const resetsAt = nextUtcMidnight(now);
    return {
      day,
      used,
      limit: this.limit,
      remaining: Math.max(0, this.limit - used),
      calls,
      requestCap: this.requestCap,
      exhausted: used >= this.limit || (this.requestCap > 0 && calls >= this.requestCap),
      resetsAt,
      retryAfterSeconds: Math.max(1, Math.ceil((resetsAt.getTime() - now.getTime()) / MS_PER_SECOND)),
    };
  }

  /** @throws AnswerRequestError `budget_exhausted` (with the seconds until the next UTC midnight) when today's budget is used up. */
  public async assertAvailable(): Promise<void> {
    const status = await this.getStatus();
    if (status.exhausted) {
      throw new AnswerRequestError('budget_exhausted', 'the daily question budget is used up, try again tomorrow', status.retryAfterSeconds);
    }
  }

  /** Adds the usage of one LLM call to today's counter, atomically. */
  public async record(usage: LlmUsage): Promise<void> {
    await this.pool.query(
      `INSERT INTO llm_budget_usage AS budget (day, prompt_tokens, completion_tokens, calls, estimated_calls)
       VALUES ($1::date, $2, $3, 1, $4)
       ON CONFLICT (day) DO UPDATE SET
         prompt_tokens = budget.prompt_tokens + excluded.prompt_tokens,
         completion_tokens = budget.completion_tokens + excluded.completion_tokens,
         calls = budget.calls + 1,
         estimated_calls = budget.estimated_calls + excluded.estimated_calls,
         updated_at = now()`,
      [
        utcDay(this.clock.now()),
        Math.max(0, Math.round(usage.promptTokens)),
        Math.max(0, Math.round(usage.completionTokens)),
        usage.estimated === true ? 1 : 0,
      ]
    );
  }

  /** Gauges for MAPCO-12504's alerts, read from the database when /metrics is scraped, so every replica reports the shared value. */
  private registerMetrics(registry: Registry): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- prom-client's collect() has its own `this`
    const service = this;
    const registers = [registry];
    new Gauge({
      name: 'azimuth_budget_tokens_used',
      help: 'Tokens (prompt + completion) of all LLM calls used so far on the current UTC day, shared by all replicas',
      registers,
      async collect(): Promise<void> {
        try {
          this.set((await service.getStatus()).used);
        } catch (error) {
          service.logger.warn({ msg: 'could not read the budget for the metrics', err: error });
        }
      },
    });
    const limit = new Gauge({ name: 'azimuth_budget_tokens_limit', help: 'The daily token budget', registers });
    limit.set(this.limit);
  }
}

export { BudgetService, utcDay, nextUtcMidnight };
export type { BudgetStatus, LlmUsage, UsageRecorder };
