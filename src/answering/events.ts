import type { Source } from '@src/retrieval/sources';
import type { SuggestedRequest } from './pastedRequest';

/** The answer contract shared by every transport (the widget SSE endpoint now, A2A later). See the design §3. */
export type AnswerOutcome = 'answered' | 'not_covered' | 'refused' | 'handoff';

export type AnswerErrorCode = 'llm_unavailable' | 'budget_exhausted' | 'internal';

export interface SourcesEventData {
  conversationId: string;
  messageId: string;
  sources: Source[];
}

export interface TextEventData {
  delta: string;
}

export interface DoneEventData {
  conversationId: string;
  messageId: string;
  /** The sources actually cited in the text, deduplicated, in order of first citation; empty unless `answered`. */
  citations: Source[];
  outcome: AnswerOutcome;
  /**
   * The request the server appended after the answer (MAPCO-12498, MAPCO-12503): present only when the user pasted a request and a
   * corrected one passed the request check (`checked`: against an OpenAPI spec) or was built from a documented example.
   */
  suggestedRequest?: SuggestedRequest;
}

export interface ErrorEventData {
  code: AnswerErrorCode;
  message: string;
}

/** In order: one `sources`, any number of `text`, then exactly one terminal `done` or `error`. */
export type AnswerEvent =
  | { event: 'sources'; data: SourcesEventData }
  | { event: 'text'; data: TextEventData }
  | { event: 'done'; data: DoneEventData }
  | { event: 'error'; data: ErrorEventData };

/** Codes of the failures that happen before any event, which the transport reports instead of a stream (HTTP JSON errors). */
export type AnswerRequestErrorCode = 'not_ready' | 'conversation_not_found' | 'question_too_long' | 'rate_limited' | 'budget_exhausted';

/** Thrown by the answer stream before its first event. */
export class AnswerRequestError extends Error {
  public constructor(
    public readonly code: AnswerRequestErrorCode,
    message: string,
    /** For `rate_limited` and `budget_exhausted`: seconds until a retry can succeed, sent as `Retry-After`. */
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'AnswerRequestError';
  }
}
