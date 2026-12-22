export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ChatModelEvent =
  /** The first token of `model` arrived; from now on there is no fallback to another model. */
  | { type: 'start'; model: string }
  | { type: 'delta'; text: string }
  /** An attempt's total token usage, when the provider reports it: last for the answering model, also for a fallback attempt that sent no text. */
  | { type: 'usage'; model: string; promptTokens: number; completionTokens: number };

export interface ChatStreamOptions {
  /** Aborts the request, e.g. when the client disconnects. */
  signal?: AbortSignal;
}

/** A streaming chat completion endpoint. The answering pipeline only depends on this interface. */
export interface ChatModel {
  /**
   * Streams the completion of `messages`.
   * @throws LlmUnavailableError when no model could answer (or one failed mid-answer); an abort error when `signal` aborted
   */
  stream: (messages: readonly ChatMessage[], options?: ChatStreamOptions) => AsyncIterable<ChatModelEvent>;
}

export class LlmUnavailableError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LlmUnavailableError';
  }
}
