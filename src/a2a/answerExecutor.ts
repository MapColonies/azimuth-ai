import { randomUUID } from 'node:crypto';
import type { Logger } from '@map-colonies/js-logger';
import { TaskState, type Message, type TaskStatus } from '@a2a-js/sdk';
import { AgentEvent, type AgentExecutor, type ExecutionEventBus, type RequestContext } from '@a2a-js/sdk/server';
import { describeError } from '@common/safeError';
import type { AnswerService } from '@src/answering/answerService';
import { AnswerRequestError, type DoneEventData } from '@src/answering/events';
import { agentMessage, answerChunk, finalAnswerArtifact } from './answerArtifact';
import { isStreaming, startsNewConversation } from './requestHandler';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Why a task failed, as the Orchestrator sees it: the code of the widget contract and a sentence it can relay. */
interface Failure {
  code: string;
  reason: string;
  retryAfterSeconds?: number;
}

type Ending = { state: 'completed'; outcome: DoneEventData['outcome'] } | { state: 'failed'; failure: Failure } | { state: 'canceled' };

/** The text of a message: its text parts, joined. Data, file and URL parts are not read. */
function questionOf(message: Message): string {
  return message.parts
    .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
    .filter((text) => text !== '')
    .join('\n');
}

const MAX_REMEMBERED_CONTEXTS = 1000;

/**
 * The A2A adapter of the answer core, so an Orchestrator gets the same answers as the widget: one task per message, answered by
 * the transport-agnostic `AnswerService`, which applies the credential removal, the conversations, the limits and the daily budget
 * shared with the widget.
 *
 * - `contextId` is the conversation id: a message without one starts a new conversation under the id the server generated; an unknown
 *   or expired one, or one of another client's, fails the task with a reason.
 * - The answer is one artifact. A streamed call sends it in chunks (each the new text, `append` after the first) and ends with ONE
 *   complete replacement (`append: false`, `lastChunk: true`): the Markdown with cited sources as links plus a data part. A blocking
 *   call gets only that final artifact. Then the task completes.
 * - Every failure (limits, budget, the LLM, an unknown conversation) is a failed task whose status message states the reason, with
 *   the contract code in the message metadata; nothing is thrown at the SDK.
 */
class AnswerExecutor implements AgentExecutor {
  private readonly running = new Map<string, AbortController>();
  /** taskId to contextId of the latest tasks, so a cancel that finds nothing running can still name the task's own context. Bounded. */
  private readonly contexts = new Map<string, string>();

  public constructor(
    private readonly answerService: AnswerService,
    private readonly logger: Logger
  ) {}

  public async execute(requestContext: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = requestContext;
    const startedAt = performance.now();
    const streaming = isStreaming(requestContext);
    const client = requestContext.context.user?.userName;
    // a conversation belongs to the client (API key) that started it: another client's contextId is an unknown conversation
    const owner = `a2a:${client ?? 'unknown'}`;
    this.rememberContext(taskId, contextId);

    bus.publish(
      AgentEvent.task({ id: taskId, contextId, status: this.status(TaskState.TASK_STATE_SUBMITTED), artifacts: [], history: [], metadata: undefined })
    );
    const ending = await this.answer(requestContext, bus, streaming, owner);
    this.publishEnding(requestContext, bus, ending);
    bus.finished();
    this.logger.info({
      msg: 'a2a task finished',
      taskId,
      contextId,
      client,
      streaming,
      state: ending.state,
      ...(ending.state === 'completed' ? { outcome: ending.outcome } : {}),
      ...(ending.state === 'failed' ? { code: ending.failure.code } : {}),
      durationMs: Math.round(performance.now() - startedAt),
    });
  }

  /** Stops the answer of a running task; its execution then ends the task as canceled. */
  public async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
    const controller = this.running.get(taskId);
    if (controller !== undefined) {
      controller.abort();
      return Promise.resolve();
    }
    // nothing running under this id any more: the task can only be marked canceled
    const contextId = this.contexts.get(taskId) ?? '';
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: this.status(TaskState.TASK_STATE_CANCELED), metadata: undefined }));
    return Promise.resolve();
  }

  private rememberContext(taskId: string, contextId: string): void {
    this.contexts.set(taskId, contextId);
    if (this.contexts.size > MAX_REMEMBERED_CONTEXTS) {
      const oldest = this.contexts.keys().next();
      if (oldest.done !== true) {
        this.contexts.delete(oldest.value);
      }
    }
  }

  private async answer(requestContext: RequestContext, bus: ExecutionEventBus, streaming: boolean, owner: string): Promise<Ending> {
    const { taskId, contextId } = requestContext;
    const message = questionOf(requestContext.userMessage);
    if (message.trim() === '') {
      return { state: 'failed', failure: { code: 'invalid_request', reason: 'the message has no text part with a question' } };
    }
    const isNew = startsNewConversation(requestContext);
    if (!isNew && !UUID.test(contextId)) {
      // conversation ids are server-issued uuids: anything else cannot be one
      return { state: 'failed', failure: { code: 'conversation_not_found', reason: 'the conversation is unknown or has expired, start a new one' } };
    }

    const controller = new AbortController();
    this.running.set(taskId, controller);
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: this.status(TaskState.TASK_STATE_WORKING), metadata: undefined }));
    let text = '';
    let chunks = 0;
    try {
      const events = this.answerService.answer(
        isNew ? { message, newConversationId: contextId, owner } : { message, conversationId: contextId, owner },
        { signal: controller.signal }
      );
      for await (const event of events) {
        switch (event.event) {
          case 'sources':
            break;
          case 'text':
            text += event.data.delta;
            if (streaming) {
              bus.publish(
                AgentEvent.artifactUpdate({
                  taskId,
                  contextId,
                  artifact: answerChunk(event.data.delta),
                  append: chunks > 0,
                  lastChunk: false,
                  metadata: undefined,
                })
              );
              chunks++;
            }
            break;
          case 'done':
            // the complete answer replaces the streamed chunks
            bus.publish(
              AgentEvent.artifactUpdate({
                taskId,
                contextId,
                artifact: finalAnswerArtifact(text, event.data),
                append: false,
                lastChunk: true,
                metadata: undefined,
              })
            );
            return { state: 'completed', outcome: event.data.outcome };
          case 'error':
            return { state: 'failed', failure: { code: event.data.code, reason: event.data.message } };
        }
      }
      // the answer stream ends without a terminal event only when it was aborted
      return controller.signal.aborted ? { state: 'canceled' } : { state: 'failed', failure: { code: 'internal', reason: 'internal error' } };
    } catch (error) {
      if (error instanceof AnswerRequestError) {
        return {
          state: 'failed',
          failure: {
            code: error.code,
            reason: error.message,
            ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
          },
        };
      }
      if (controller.signal.aborted) {
        return { state: 'canceled' };
      }
      // described without its message: an error message can quote the question
      this.logger.error({ msg: 'a2a answer failed', taskId, contextId, err: describeError(error) });
      return { state: 'failed', failure: { code: 'internal', reason: 'internal error' } };
    } finally {
      this.running.delete(taskId);
    }
  }

  private publishEnding(requestContext: RequestContext, bus: ExecutionEventBus, ending: Ending): void {
    const { taskId, contextId } = requestContext;
    let status: TaskStatus;
    if (ending.state === 'completed') {
      status = this.status(TaskState.TASK_STATE_COMPLETED);
    } else if (ending.state === 'canceled') {
      status = this.status(TaskState.TASK_STATE_CANCELED);
    } else {
      const { code, reason, retryAfterSeconds } = ending.failure;
      status = this.status(
        TaskState.TASK_STATE_FAILED,
        agentMessage({ messageId: randomUUID(), taskId, contextId }, reason, {
          code,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        })
      );
    }
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status, metadata: undefined }));
  }

  private status(state: TaskState, message?: Message): TaskStatus {
    return { state, message, timestamp: new Date().toISOString() };
  }
}

export { AnswerExecutor };
