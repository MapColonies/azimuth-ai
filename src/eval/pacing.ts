import { setTimeout as delay } from 'node:timers/promises';

/** The error code of an answer the provider could not give (rate limited, down): never a result, the item stays pending. */
const LLM_UNAVAILABLE = 'llm_unavailable';

const DEFAULT_RETRIES = 2;
/** Long enough for a per-minute limit to reset. */
const DEFAULT_RETRY_WAIT_MS = 60_000;
/** Stop after this many items in a row failed (the provider is probably out of quota). */
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3;
const MS_PER_SECOND = 1000;

interface PacingOptions {
  /** Further attempts of an item whose answer was `llm_unavailable`, each after `retryWaitMs`. */
  retries?: number;
  retryWaitMs?: number;
  /** Before every item but the first that sends requests, to stay under a per-minute limit. */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const isUnavailable = (result: { errorCode?: string }): boolean => result.errorCode === LLM_UNAVAILABLE;

/** Paces the items of one run and retries the answers the provider could not give. */
class Pacer {
  private first = true;
  private readonly sleep: (ms: number) => Promise<void>;

  public constructor(
    private readonly options: PacingOptions = {},
    private readonly log?: (message: string) => void
  ) {
    this.sleep = options.sleep ?? (async (ms): Promise<void> => delay(ms));
  }

  public async beforeItem(): Promise<void> {
    const pauseMs = this.options.pauseMs ?? 0;
    if (!this.first && pauseMs > 0) {
      await this.sleep(pauseMs);
    }
    this.first = false;
  }

  /**
   * Answers, and while the answer is `llm_unavailable` and `mayRetry` allows it (the daily cap), waits and answers again.
   * @returns the last answer, still `llm_unavailable` when every attempt was
   */
  public async answer<T extends { errorCode?: string }>(id: string, answer: () => Promise<T>, mayRetry: () => boolean): Promise<T> {
    const retries = this.options.retries ?? DEFAULT_RETRIES;
    const waitMs = this.options.retryWaitMs ?? DEFAULT_RETRY_WAIT_MS;
    let result = await answer();
    for (let retry = 1; retry <= retries && isUnavailable(result) && mayRetry(); retry++) {
      this.log?.(`${id}: the LLM is unavailable, retry ${retry} of ${retries} in ${Math.round(waitMs / MS_PER_SECOND)} s`);
      await this.sleep(waitMs);
      result = await answer();
    }
    return result;
  }
}

export { Pacer, isUnavailable, DEFAULT_MAX_CONSECUTIVE_ERRORS };
export type { PacingOptions };
