/* eslint-disable @typescript-eslint/naming-convention */
/** DI tokens of the limits and budget modules (MAPCO-12499). */
export const LIMITS_SERVICES = {
  /** The raw LLM client. `SERVICES.CHAT_MODEL` is this client wrapped so that every call counts against the daily budget. */
  LLM_CLIENT: Symbol('LlmClient'),
  /** A `Clock`; tests replace it to move through UTC days. */
  CLOCK: Symbol('Clock'),
  /** The express middleware of the per client IP rate limit. */
  IP_RATE_LIMIT_MIDDLEWARE: Symbol('IpRateLimitMiddleware'),
} satisfies Record<string, symbol>;
/* eslint-enable @typescript-eslint/naming-convention */

export interface Clock {
  now: () => Date;
}

export const systemClock: Clock = { now: () => new Date() };
