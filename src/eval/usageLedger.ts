import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ChatMessage, ChatModel, ChatModelEvent, ChatStreamOptions } from '@src/llm/chatModel';
import { JSON_INDENT } from './passMarks';

/** The OpenRouter free tier allows this many requests per day (spec §5). */
const FREE_TIER_DAILY_REQUESTS = 50;
/** `YYYY-MM-DD`. */
const DATE_LENGTH = 10;

/** Thrown instead of sending a request that would go over the daily cap. */
class DailyCapReachedError extends Error {
  public constructor(cap: number) {
    super(`the daily LLM request cap of ${cap} is reached`);
    this.name = 'DailyCapReachedError';
  }
}

interface LedgerOptions {
  dailyCap: number;
  now?: () => Date;
}

/**
 * Counts the LLM requests sent per UTC day in a small JSON file, so runs on different days (and different runs on the same day)
 * share one budget, like the provider's quota. Every request that is sent counts, answered or not.
 */
class UsageLedger {
  private refused = false;
  private days: Record<string, number> = {};

  public constructor(
    private readonly file: string,
    private readonly options: LedgerOptions
  ) {
    let text: string;
    try {
      text = readFileSync(file, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // the first run: nothing was counted yet
        return;
      }
      throw new Error(`cannot read the LLM usage ledger ${file}: fix or remove it (an empty ledger would reset today's count)`, { cause: error });
    }
    try {
      const parsed = JSON.parse(text) as { days?: Record<string, number> } | null;
      this.days = parsed?.days ?? {};
      if (typeof this.days !== 'object') {
        throw new TypeError('"days" is not an object');
      }
    } catch (error) {
      // a corrupt ledger must not silently reset the day's count: that could send more requests than the provider's quota allows
      throw new Error(`the LLM usage ledger ${file} is corrupt: fix or remove it (an empty ledger would reset today's count)`, { cause: error });
    }
  }

  public get dailyCap(): number {
    return this.options.dailyCap;
  }

  /** Whether a request was refused because of the cap since the last `resetCapFlag`. */
  public get capReached(): boolean {
    return this.refused;
  }

  public resetCapFlag(): void {
    this.refused = false;
  }

  public markCapReached(): void {
    this.refused = true;
  }

  public today(): string {
    return (this.options.now?.() ?? new Date()).toISOString().slice(0, DATE_LENGTH);
  }

  public usedToday(): number {
    return this.days[this.today()] ?? 0;
  }

  public remaining(): number {
    return Math.max(0, this.options.dailyCap - this.usedToday());
  }

  /** Counts one provider request about to be sent, or throws `DailyCapReachedError` (and flags it) when the cap is used up. */
  public countAttempt(): void {
    if (this.remaining() <= 0) {
      this.markCapReached();
      throw new DailyCapReachedError(this.dailyCap);
    }
    this.record();
  }

  /** Counts one request sent now. */
  public record(): void {
    const day = this.today();
    this.days[day] = (this.days[day] ?? 0) + 1;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ days: this.days }, null, JSON_INDENT), 'utf-8');
    renameSync(temporary, this.file);
  }
}

/**
 * A `ChatModel` decorator that counts every `stream` call against the ledger and refuses over the cap. The engine itself counts per
 * provider attempt instead (`createChatModel`'s `onAttempt` hook with `UsageLedger.countAttempt`), because a fallback model is another
 * request of the provider's quota; this wrapper is for models that make one request per call.
 */
class CountingChatModel implements ChatModel {
  public constructor(
    private readonly inner: ChatModel,
    private readonly ledger: UsageLedger
  ) {}

  public async *stream(messages: readonly ChatMessage[], options?: ChatStreamOptions): AsyncGenerator<ChatModelEvent> {
    this.ledger.countAttempt();
    yield* this.inner.stream(messages, options);
  }
}

export { UsageLedger, CountingChatModel, DailyCapReachedError, FREE_TIER_DAILY_REQUESTS };
