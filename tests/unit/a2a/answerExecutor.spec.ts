import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { pino } from 'pino';
import { Role, TaskState, type SendMessageRequest, type Task } from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  InMemoryTaskStore,
  RequestContext,
  ServerCallContext,
  type AgentExecutionEvent,
  type ExecutionEventBus,
} from '@a2a-js/sdk/server';
import { AnswerExecutor } from '@src/a2a/answerExecutor';
import { withCallFacts } from '@src/a2a/requestHandler';
import { buildAgentCard } from '@src/a2a/agentCard';
import type { AnswerOptions, AnswerRequest, AnswerService } from '@src/answering/answerService';
import { AnswerRequestError, type AnswerEvent } from '@src/answering/events';

const SOURCE = { id: 1, title: 'Raster', url: 'https://portal.test/docs/raster', kind: 'page' as const };

/** An answer service that plays a script of events and records what it was asked. */
function scriptedService(script: (request: AnswerRequest, options: AnswerOptions) => AsyncGenerator<AnswerEvent>): {
  service: AnswerService;
  requests: AnswerRequest[];
} {
  const requests: AnswerRequest[] = [];
  const service = {
    answer: (request: AnswerRequest, options: AnswerOptions = {}): AsyncGenerator<AnswerEvent> => {
      requests.push(request);
      return script(request, options);
    },
  } as unknown as AnswerService;
  return { service, requests };
}

async function* answered(request: AnswerRequest): AsyncGenerator<AnswerEvent> {
  await Promise.resolve();
  const conversationId = request.conversationId ?? request.newConversationId ?? 'none';
  yield { event: 'sources', data: { conversationId, messageId: 'm1', sources: [SOURCE] } };
  yield { event: 'text', data: { delta: 'Use the ' } };
  yield { event: 'text', data: { delta: 'bbox [1].' } };
  yield { event: 'done', data: { conversationId, messageId: 'm1', citations: [SOURCE], outcome: 'answered' } };
}

function recordingBus(): ExecutionEventBus & { events: AgentExecutionEvent[]; finishedCalls: number } {
  const bus = {
    events: [] as AgentExecutionEvent[],
    finishedCalls: 0,
    publish: (event: AgentExecutionEvent): void => {
      bus.events.push(event);
    },
    finished: (): void => {
      bus.finishedCalls++;
    },
  };
  return bus as unknown as ExecutionEventBus & { events: AgentExecutionEvent[]; finishedCalls: number };
}

function requestContext(
  options: { text?: string; contextId?: string; newConversation?: boolean; streaming?: boolean; task?: Task; client?: string } = {}
): RequestContext {
  const contextId = options.contextId ?? randomUUID();
  const taskId = randomUUID();
  const client = options.client;
  const context = new ServerCallContext(client === undefined ? {} : { user: { isAuthenticated: true, userName: client } });
  context.state.set('azimuth.newConversation', options.newConversation ?? true);
  context.state.set('azimuth.streaming', options.streaming ?? false);
  const request: SendMessageRequest = {
    tenant: '',
    message: {
      messageId: randomUUID(),
      contextId,
      taskId,
      role: Role.ROLE_USER,
      parts: [
        { content: { $case: 'text', value: options.text ?? 'How do I find the bbox?' }, metadata: undefined, filename: '', mediaType: 'text/plain' },
      ],
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
    configuration: undefined,
    metadata: undefined,
  };
  return new RequestContext(request, taskId, contextId, context, options.task);
}

const logger = pino({ enabled: false });

function kinds(events: AgentExecutionEvent[]): string[] {
  return events.map((event) => (event.kind === 'statusUpdate' ? `status:${TaskState[event.data.status?.state ?? 0]}` : event.kind));
}

describe('AnswerExecutor', () => {
  it('should stream chunks, then one complete replacement, then completed', async () => {
    const { service } = scriptedService(answered);
    const bus = recordingBus();

    await new AnswerExecutor(service, logger).execute(requestContext({ streaming: true }), bus);

    expect(kinds(bus.events)).toEqual([
      'task',
      'status:TASK_STATE_WORKING',
      'artifactUpdate',
      'artifactUpdate',
      'artifactUpdate',
      'status:TASK_STATE_COMPLETED',
    ]);

    const updates = bus.events.flatMap((event) => (event.kind === 'artifactUpdate' ? [event.data] : []));

    expect(updates.map(({ append, lastChunk }) => [append, lastChunk])).toEqual([
      [false, false],
      [true, false],
      [false, true],
    ]);
    expect(updates[2]?.artifact?.parts[0]?.content?.value).toBe(
      'Use the bbox [[1]](https://portal.test/docs/raster).\n\nSources:\n1. [Raster](https://portal.test/docs/raster)'
    );
    expect(bus.finishedCalls).toBe(1);
  });

  it('should send only the complete artifact on a blocking call', async () => {
    const { service } = scriptedService(answered);
    const bus = recordingBus();

    await new AnswerExecutor(service, logger).execute(requestContext({ streaming: false }), bus);

    const updates = bus.events.flatMap((event) => (event.kind === 'artifactUpdate' ? [event.data] : []));

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ append: false, lastChunk: true });
  });

  it('should start a new conversation under the generated contextId, and continue a given one', async () => {
    const { service, requests } = scriptedService(answered);
    const fresh = requestContext({ newConversation: true, client: 'key-1234abcd' });
    const followUp = requestContext({ newConversation: false, client: 'key-1234abcd' });

    await new AnswerExecutor(service, logger).execute(fresh, recordingBus());
    await new AnswerExecutor(service, logger).execute(followUp, recordingBus());

    expect(requests).toEqual([
      // the conversation belongs to the client (API key) that started it
      { message: 'How do I find the bbox?', newConversationId: fresh.contextId, owner: 'a2a:key-1234abcd' },
      { message: 'How do I find the bbox?', conversationId: followUp.contextId, owner: 'a2a:key-1234abcd' },
    ]);
  });

  it('should fail a contextId that cannot be a conversation id without asking the answer service', async () => {
    const { service, requests } = scriptedService(answered);
    const bus = recordingBus();

    await new AnswerExecutor(service, logger).execute(requestContext({ newConversation: false, contextId: 'my-own-context' }), bus);

    const last = bus.events.at(-1);

    expect(requests).toEqual([]);
    expect(last?.kind === 'statusUpdate' && last.data.status).toMatchObject({
      state: TaskState.TASK_STATE_FAILED,
      message: { role: Role.ROLE_AGENT, metadata: { code: 'conversation_not_found' } },
    });
  });

  it('should fail a message without text', async () => {
    const { service } = scriptedService(answered);
    const bus = recordingBus();

    await new AnswerExecutor(service, logger).execute(requestContext({ text: '  ' }), bus);

    const last = bus.events.at(-1);

    expect(last?.kind === 'statusUpdate' && last.data.status?.message?.metadata).toEqual({ code: 'invalid_request' });
  });

  it('should fail the task with the reason of a request error (limits, budget, conversation)', async () => {
    const { service } = scriptedService(
      // eslint-disable-next-line require-yield -- refused before the first event, like AnswerService
      async function* () {
        await Promise.resolve();
        throw new AnswerRequestError('budget_exhausted', 'the daily question budget is used up, try again tomorrow', 3600);
      }
    );
    const bus = recordingBus();

    await new AnswerExecutor(service, logger).execute(requestContext(), bus);

    const last = bus.events.at(-1);

    expect(last?.kind === 'statusUpdate' && last.data.status).toMatchObject({
      state: TaskState.TASK_STATE_FAILED,
      message: {
        parts: [{ content: { $case: 'text', value: 'the daily question budget is used up, try again tomorrow' } }],
        metadata: { code: 'budget_exhausted', retryAfterSeconds: 3600 },
      },
    });
  });

  it('should fail the task on an error event after part of the answer', async () => {
    const { service } = scriptedService(async function* () {
      await Promise.resolve();
      yield { event: 'sources', data: { conversationId: 'c', messageId: 'm', sources: [SOURCE] } };
      yield { event: 'text', data: { delta: 'Use' } };
      yield { event: 'error', data: { code: 'llm_unavailable', message: 'the language model is unavailable, try again later' } };
    });
    const bus = recordingBus();

    await new AnswerExecutor(service, logger).execute(requestContext({ streaming: true }), bus);

    const last = bus.events.at(-1);

    expect(last?.kind === 'statusUpdate' && last.data.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(last?.kind === 'statusUpdate' && last.data.status?.message?.metadata).toEqual({ code: 'llm_unavailable' });
    expect(bus.events.some((event) => event.kind === 'artifactUpdate' && event.data.lastChunk)).toBe(false);
  });

  it('should fail with internal error, without its message, when the answer service throws', async () => {
    const { service } = scriptedService(
      // eslint-disable-next-line require-yield -- an unexpected failure
      async function* () {
        await Promise.resolve();
        throw new Error('database said: the question was "secret text"');
      }
    );
    const bus = recordingBus();

    await new AnswerExecutor(service, logger).execute(requestContext(), bus);

    const last = bus.events.at(-1);

    expect(last?.kind === 'statusUpdate' && last.data.status?.message?.parts[0]?.content?.value).toBe('internal error');
  });

  it('should cancel a running answer', async () => {
    let markStarted = (): void => undefined;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const { service } = scriptedService(async function* (_request, options) {
      yield { event: 'sources', data: { conversationId: 'c', messageId: 'm', sources: [] } };
      markStarted();
      // like AnswerService: an aborted answer ends without a terminal event
      await new Promise((resolve) => options.signal?.addEventListener('abort', resolve));
    });
    const executor = new AnswerExecutor(service, logger);
    const context = requestContext();
    const bus = recordingBus();

    const running = executor.execute(context, bus);
    await started;
    await executor.cancelTask(context.taskId, bus);
    await running;

    const last = bus.events.at(-1);

    expect(last?.kind === 'statusUpdate' && last.data.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it('should name the context of the task when a cancel finds nothing running', async () => {
    const { service } = scriptedService(async function* () {
      yield { event: 'sources', data: { conversationId: 'c', messageId: 'm', sources: [] } };
      await Promise.resolve();
    });
    const executor = new AnswerExecutor(service, logger);
    const context = requestContext();
    await executor.execute(context, recordingBus());
    const bus = recordingBus();

    await executor.cancelTask(context.taskId, bus);

    const last = bus.events.at(-1);

    expect(last?.kind === 'statusUpdate' && last.data.contextId).toBe(context.contextId);
    expect(last?.kind === 'statusUpdate' && last.data.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });
});

describe('withCallFacts', () => {
  it('should mark a message without contextId as a new conversation, and a streaming call as streaming', async () => {
    const seen: { newConversation: unknown; streaming: unknown }[] = [];
    const executor = {
      execute: async (context: RequestContext, bus: ExecutionEventBus): Promise<void> => {
        seen.push({
          newConversation: context.context.state.get('azimuth.newConversation'),
          streaming: context.context.state.get('azimuth.streaming'),
        });
        bus.publish({
          kind: 'message',
          data: {
            messageId: 'r',
            contextId: context.contextId,
            taskId: '',
            role: Role.ROLE_AGENT,
            parts: [],
            metadata: undefined,
            extensions: [],
            referenceTaskIds: [],
          },
        });
        bus.finished();
        return Promise.resolve();
      },
      cancelTask: vi.fn(),
    };
    const card = buildAgentCard({ publicUrl: 'https://engine.test/a2a', apiKeyHeader: 'x-api-key', portalUrl: 'https://portal.test', version: '1' });
    const handler = withCallFacts(new DefaultRequestHandler(card, new InMemoryTaskStore(), executor));
    const params = (contextId: string): SendMessageRequest => ({
      tenant: '',
      message: {
        messageId: randomUUID(),
        contextId,
        taskId: '',
        role: Role.ROLE_USER,
        parts: [{ content: { $case: 'text', value: 'q' }, metadata: undefined, filename: '', mediaType: '' }],
        metadata: undefined,
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: undefined,
      metadata: undefined,
    });

    await handler.sendMessage(params(''), new ServerCallContext());
    await handler.sendMessage(params(randomUUID()), new ServerCallContext());
    const streamed: unknown[] = [];
    for await (const event of handler.sendMessageStream(params(''), new ServerCallContext())) {
      streamed.push(event);
    }

    expect(seen).toEqual([
      { newConversation: true, streaming: false },
      { newConversation: undefined, streaming: false },
      { newConversation: true, streaming: true },
    ]);
    await expect(handler.getAgentCard()).resolves.toBe(card);
  });

  it('should refuse a message that names a task, in both calls, before the executor runs', async () => {
    const execute = vi.fn();
    const card = buildAgentCard({ publicUrl: 'https://engine.test/a2a', apiKeyHeader: 'x-api-key', portalUrl: 'https://portal.test', version: '1' });
    const handler = withCallFacts(new DefaultRequestHandler(card, new InMemoryTaskStore(), { execute, cancelTask: vi.fn() }));
    const params: SendMessageRequest = {
      tenant: '',
      message: {
        messageId: randomUUID(),
        contextId: randomUUID(),
        taskId: randomUUID(),
        role: Role.ROLE_USER,
        parts: [{ content: { $case: 'text', value: 'q' }, metadata: undefined, filename: '', mediaType: '' }],
        metadata: undefined,
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: undefined,
      metadata: undefined,
    };

    await expect(handler.sendMessage(params, new ServerCallContext())).rejects.toThrow(/no taskId/);
    await expect(handler.sendMessageStream(params, new ServerCallContext()).next()).rejects.toThrow(/no taskId/);
    expect(execute).not.toHaveBeenCalled();
  });
});
