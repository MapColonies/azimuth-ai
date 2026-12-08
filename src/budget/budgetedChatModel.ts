import type { Logger } from '@map-colonies/js-logger';
import type { ChatMessage, ChatModel, ChatModelEvent, ChatStreamOptions } from '@src/llm/chatModel';
import type { UsageRecorder } from './budgetService';

const CHARS_PER_TOKEN = 4;

function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Counts the tokens of every call of the wrapped model against the daily budget, so no caller (answer, rewrite, future adapters)
 * can forget to. Every usage the provider reports is recorded as it arrives, one per attempt, so a fallback attempt that was billed
 * but sent no text counts too. An answer that got going but never reported usage (the client left mid-answer, the provider sends
 * none) is counted from an estimate of the text sizes instead, so it is not free. Attempts that failed without a usage cost nothing.
 *
 * A failure to record is logged and never fails the answer.
 */
class BudgetedChatModel implements ChatModel {
  public constructor(
    private readonly inner: ChatModel,
    private readonly recorder: UsageRecorder,
    private readonly logger?: Logger
  ) {}

  public async *stream(messages: readonly ChatMessage[], options?: ChatStreamOptions): AsyncGenerator<ChatModelEvent> {
    let started = false;
    let answerRecorded = false;
    let completionChars = 0;
    try {
      for await (const event of this.inner.stream(messages, options)) {
        if (event.type === 'start') {
          started = true;
        } else if (event.type === 'delta') {
          completionChars += event.text.length;
        } else {
          answerRecorded ||= started;
          await this.safeRecord(event.promptTokens, event.completionTokens, false);
        }
        yield event;
      }
    } finally {
      if (started && !answerRecorded) {
        const promptChars = messages.reduce((sum, message) => sum + message.content.length, 0);
        await this.safeRecord(estimateTokens(promptChars), estimateTokens(completionChars), true);
      }
    }
  }

  private async safeRecord(promptTokens: number, completionTokens: number, estimated: boolean): Promise<void> {
    try {
      await this.recorder.record({ promptTokens, completionTokens, estimated });
    } catch (error) {
      this.logger?.error({ msg: 'could not record LLM usage against the daily budget', promptTokens, completionTokens, err: error });
    }
  }
}

export { BudgetedChatModel, estimateTokens };
