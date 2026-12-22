import type { Logger } from '@map-colonies/js-logger';
import { OpenAI, APIConnectionError, APIError } from 'openai';
import { LlmUnavailableError, type ChatMessage, type ChatModel, type ChatModelEvent, type ChatStreamOptions } from './chatModel';

interface OpenAiChatModelOptions {
  /** The provider's OpenAI compatible API base, such as `openrouter.ai/api/v1`, or the fake LLM's `localhost:8090/v1`. */
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  /** Tried in order after `model`. */
  fallbackModels: string[];
  /** Per model attempt, from sending the request to the last token. */
  timeoutMs: number;
  maxTokens: number;
  temperature: number;
}

const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

class AttemptTimeoutError extends Error {
  public constructor(timeoutMs: number) {
    super(`no complete answer within ${timeoutMs} ms`);
    this.name = 'AttemptTimeoutError';
  }
}

class EmptyCompletionError extends Error {
  public constructor() {
    super('the model returned no content');
    this.name = 'EmptyCompletionError';
  }
}

/** Whether a failure before the first token should move on to the next model: rate limits, server errors, timeouts, connection errors. */
function isFallbackWorthy(error: unknown): boolean {
  if (error instanceof AttemptTimeoutError || error instanceof EmptyCompletionError || error instanceof APIConnectionError) {
    return true;
  }
  const status = statusOf(error);
  return status !== undefined && (status === HTTP_TOO_MANY_REQUESTS || status >= HTTP_SERVER_ERROR);
}

function statusOf(error: unknown): number | undefined {
  return error instanceof APIError ? (error as { status?: number }).status : undefined;
}

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
}

function describe(error: unknown): { status?: number; reason: string } {
  return { status: statusOf(error), reason: error instanceof Error ? error.name : 'unknown' };
}

/**
 * Any OpenAI compatible chat completions API through the official `openai` SDK. The provider is configuration only (base URL, key,
 * models): OpenRouter free models in development, a provided API in production. No retries on the same model (the free tier counts
 * every request); instead it falls back to the next model on 429, 5xx or a timeout before the first token.
 */
class OpenAiChatModel implements ChatModel {
  private readonly client?: OpenAI;

  /**
   * @param beforeAttempt called with the model name before every request to the provider (fallback attempts included); it may throw to
   * refuse the request. The eval harness counts the provider's daily quota with it.
   */
  public constructor(
    private readonly options: OpenAiChatModelOptions,
    private readonly logger?: Logger,
    private readonly beforeAttempt?: (model: string) => void
  ) {
    if (options.baseUrl !== undefined && options.apiKey !== undefined) {
      this.client = new OpenAI({ baseURL: options.baseUrl, apiKey: options.apiKey, maxRetries: 0, timeout: options.timeoutMs });
    }
  }

  public async *stream(messages: readonly ChatMessage[], options: ChatStreamOptions = {}): AsyncGenerator<ChatModelEvent> {
    const models = [...(this.options.model !== undefined ? [this.options.model] : []), ...this.options.fallbackModels];
    if (this.client === undefined || models.length === 0) {
      throw new LlmUnavailableError('the LLM is not configured (services.llm.baseUrl, apiKey and model)');
    }

    let lastError: unknown;
    for (const model of models) {
      let started = false;
      this.beforeAttempt?.(model);
      try {
        for await (const event of this.attempt(this.client, model, messages, options.signal)) {
          started ||= event.type === 'start';
          yield event;
        }
        return;
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw error;
        }
        if (started) {
          throw new LlmUnavailableError(`model ${model} failed while answering`, { cause: error });
        }
        if (!isFallbackWorthy(error)) {
          throw new LlmUnavailableError(`model ${model} failed`, { cause: error });
        }
        this.logger?.warn({ msg: 'LLM model failed before its first token, trying the next one', model, ...describe(error) });
        lastError = error;
      }
    }
    throw new LlmUnavailableError(`all ${models.length} configured models failed`, { cause: lastError });
  }

  private async *attempt(client: OpenAI, model: string, messages: readonly ChatMessage[], signal?: AbortSignal): AsyncGenerator<ChatModelEvent> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new AttemptTimeoutError(this.options.timeoutMs)), this.options.timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal?.aborted === true) {
      onAbort();
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const stream = await client.chat.completions.create(
        {
          model,
          messages: [...messages],
          stream: true,
          // eslint-disable-next-line @typescript-eslint/naming-convention -- OpenAI API field names
          stream_options: { include_usage: true },
          // eslint-disable-next-line @typescript-eslint/naming-convention
          max_tokens: this.options.maxTokens,
          temperature: this.options.temperature,
        },
        { signal: controller.signal }
      );

      let started = false;
      // OpenAI sends the usage once, in the last chunk; Gemini's compatible API repeats the running total on every chunk. Either way
      // the last one seen is the attempt's total, so callers get one usage event per attempt.
      let usage: { model: string; promptTokens: number; completionTokens: number } | undefined;
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta.content;
        if (typeof text === 'string' && text !== '') {
          if (!started) {
            started = true;
            yield { type: 'start', model: chunk.model || model };
          }
          yield { type: 'delta', text };
        }
        if (chunk.usage) {
          usage = { model: chunk.model || model, promptTokens: chunk.usage.prompt_tokens, completionTokens: chunk.usage.completion_tokens };
        }
      }
      // the SDK ends the stream quietly when its signal aborts: a timeout or a disconnect mid-answer must not pass for a whole answer
      if (controller.signal.aborted) {
        throw abortReasonOf(controller.signal);
      }
      if (usage !== undefined) {
        yield { type: 'usage', ...usage };
      }
      // a reasoning model can spend all of max_tokens before any text: billed (the usage above), but no answer
      if (!started) {
        throw new EmptyCompletionError();
      }
    } catch (error) {
      // the SDK surfaces our own abort as a generic abort error; report the timeout instead
      if (controller.signal.reason instanceof AttemptTimeoutError && signal?.aborted !== true) {
        throw controller.signal.reason;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

export { OpenAiChatModel };
export type { OpenAiChatModelOptions };
