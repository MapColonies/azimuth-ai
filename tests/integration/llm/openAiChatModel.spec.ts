import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import { initConfig } from '@common/config';
import { buildAnswerMessages } from '@src/answering/prompt';
import { LlmUnavailableError, type ChatModel, type ChatModelEvent } from '@src/llm/chatModel';
import { OpenAiChatModel } from '@src/llm/openAiChatModel';
import { BudgetedChatModel } from '@src/budget/budgetedChatModel';
import type { LlmUsage, UsageRecorder } from '@src/budget/budgetService';
import { startFakeLlm, type FakeLlm } from '../helpers/engine';

const MESSAGES = buildAnswerMessages('How?', [
  {
    id: 1,
    title: 'Elevation',
    url: 'https://portal.test/docs/elevation',
    kind: 'page',
    passages: [{ id: 1, path: '/docs/elevation', title: 'Elevation', kind: 'page', ordinal: 0, content: 'Elevation\n\nSend positions to /points.' }],
  },
]);

async function collect(model: ChatModel, signal?: AbortSignal): Promise<ChatModelEvent[]> {
  const events: ChatModelEvent[] = [];
  for await (const event of model.stream(MESSAGES, { signal })) {
    events.push(event);
  }
  return events;
}

describe('OpenAiChatModel', function () {
  let llm: FakeLlm;

  beforeAll(async function () {
    await initConfig(true);
    llm = await startFakeLlm();
  });

  afterAll(async function () {
    await llm.close();
  });

  it('should stream the answer, then report the token usage', async function () {
    const events = await collect(llm.chatModel());

    expect(events[0]).toEqual({ type: 'start', model: 'fake-model' });

    const text = events.flatMap((event) => (event.type === 'delta' ? [event.text] : [])).join('');

    expect(text).toBe('According to the documentation: Send positions to /points. [1]');
    expect(events.at(-1)).toEqual({
      type: 'usage',
      model: 'fake-model',
      promptTokens: expect.any(Number) as number,
      completionTokens: expect.any(Number) as number,
    });
  });

  it('should report one usage total when the provider repeats the running usage on every chunk', async function () {
    const events = await collect(llm.chatModel({ model: 'fake-running-usage' }));
    const usages = events.filter((event) => event.type === 'usage');
    const deltas = events.filter((event) => event.type === 'delta');

    expect(usages).toHaveLength(1);
    expect(events.at(-1)).toBe(usages[0]);
    expect(usages[0]).toMatchObject({ model: 'fake-running-usage', completionTokens: deltas.length });
  });

  it('should fall back through 429, 5xx and timeouts before the first token', async function () {
    const events = await collect(llm.chatModel({ model: 'fake-429', fallbackModels: ['fake-500', 'fake-hang', 'fake-model'], timeoutMs: 300 }));

    expect(events[0]).toEqual({ type: 'start', model: 'fake-model' });
  });

  it('should report the usage of an attempt that sent no text before falling back, and count it against the budget', async function () {
    const usages: LlmUsage[] = [];
    const recorder: UsageRecorder = {
      record: async (usage) => {
        usages.push(usage);
        return Promise.resolve();
      },
    };
    const model = new BudgetedChatModel(llm.chatModel({ model: 'fake-empty', fallbackModels: ['fake-model'] }), recorder);

    const events = await collect(model);

    expect(events[0]).toMatchObject({ type: 'usage', model: 'fake-empty', completionTokens: expect.any(Number) as number });
    expect(events[1]).toEqual({ type: 'start', model: 'fake-model' });
    expect(usages).toHaveLength(2);
    expect(usages.map((usage) => usage.estimated)).toEqual([false, false]);
  });

  it('should call beforeAttempt once per provider request, fallback attempts included, and let it refuse', async function () {
    const attempts: string[] = [];
    const options = {
      baseUrl: llm.baseUrl,
      apiKey: 'k',
      model: 'fake-500',
      fallbackModels: ['fake-model'],
      timeoutMs: 1000,
      maxTokens: 50,
      temperature: 0,
    };

    await collect(new OpenAiChatModel(options, undefined, (model) => attempts.push(model)));

    expect(attempts).toEqual(['fake-500', 'fake-model']);

    const before = llm.stats.completions;
    const refusing = new OpenAiChatModel(options, undefined, () => {
      throw new Error('over the cap');
    });

    await expect(collect(refusing)).rejects.toThrow('over the cap');
    expect(llm.stats.completions).toBe(before);
  });

  it('should fail with LlmUnavailableError when every model fails', async function () {
    await expect(collect(llm.chatModel({ model: 'fake-hang', fallbackModels: ['fake-429'], timeoutMs: 200 }))).rejects.toThrow(LlmUnavailableError);
  });

  it('should not fall back on a client error such as a wrong endpoint', async function () {
    const model = llm.chatModel({ baseUrl: llm.baseUrl.replace('/v1', '/nope'), fallbackModels: ['fake-model'] });

    await expect(collect(model)).rejects.toThrow('model fake-model failed');
  });

  it('should be unavailable when not configured', async function () {
    const model = new OpenAiChatModel({ fallbackModels: [], timeoutMs: 1000, maxTokens: 10, temperature: 0 });

    await expect(collect(model)).rejects.toThrow('the LLM is not configured');
  });

  it('should stop when the caller aborts', async function () {
    const controller = new AbortController();
    controller.abort();

    await expect(collect(llm.chatModel(), controller.signal)).rejects.not.toBeInstanceOf(LlmUnavailableError);
  });

  describe('mid-answer', function () {
    let slowLlm: FakeLlm;

    beforeAll(async function () {
      // 50 ms per token: an answer of about 15 tokens takes well over the timeouts below
      slowLlm = await startFakeLlm(50);
    });

    afterAll(async function () {
      await slowLlm.close();
    });

    it('should fail with LlmUnavailableError, not end quietly, when the timeout cuts the answer off', async function () {
      const events: ChatModelEvent[] = [];
      const consume = async (): Promise<void> => {
        for await (const event of slowLlm.chatModel({ timeoutMs: 300, fallbackModels: [] }).stream(MESSAGES)) {
          events.push(event);
        }
      };

      await expect(consume()).rejects.toThrow('model fake-model failed while answering');
      expect(events[0]).toEqual({ type: 'start', model: 'fake-model' });
      expect(events.some((event) => event.type === 'usage')).toBe(false);
    });

    it('should not fall back to another model after the first token', async function () {
      const before = slowLlm.stats.completions;

      await expect(collect(slowLlm.chatModel({ timeoutMs: 300, fallbackModels: ['fake-model'] }))).rejects.toThrow(LlmUnavailableError);
      expect(slowLlm.stats.completions - before).toBe(1);
    });

    it('should throw the abort, not end quietly, when the caller aborts after the first token', async function () {
      const controller = new AbortController();
      const consume = async (): Promise<void> => {
        for await (const event of slowLlm.chatModel().stream(MESSAGES, { signal: controller.signal })) {
          if (event.type === 'delta') {
            controller.abort();
          }
        }
      };

      await expect(consume()).rejects.toSatisfy((error: unknown) => error instanceof Error && error.name === 'AbortError');
    });
  });
});
