import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { CachingChatModel, hashMessages, resolveCacheSettings } from '@src/llm/cachingChatModel';
import type { ChatMessage, ChatModel, ChatModelEvent } from '@src/llm/chatModel';

const MESSAGES: ChatMessage[] = [
  { role: 'system', content: 'rules' },
  { role: 'user', content: '<sources>passage</sources> <question>SYNTHETIC q</question>' },
];

async function collect(stream: AsyncIterable<ChatModelEvent>): Promise<ChatModelEvent[]> {
  const events: ChatModelEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function filesIn(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf-8' }).filter((name) => name.endsWith('.json'));
}

describe('CachingChatModel', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'azimuth-cache-test-'));
  let dir: string;
  let counter = 0;
  let upstream: Mock<(messages: readonly ChatMessage[]) => void>;
  let inner: ChatModel;

  beforeEach(() => {
    dir = path.join(root, `c${++counter}`);
    upstream = vi.fn<(messages: readonly ChatMessage[]) => void>();
    inner = {
      async *stream(messages): AsyncGenerator<ChatModelEvent> {
        upstream(messages);
        await Promise.resolve();
        yield { type: 'start', model: 'real-model' };
        yield { type: 'delta', text: 'answer ' };
        yield { type: 'delta', text: '[1]' };
        yield { type: 'usage', model: 'real-model', promptTokens: 10, completionTokens: 2 };
      },
    };
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function cache(overrides: Partial<ConstructorParameters<typeof CachingChatModel>[1]> = {}, wrapped: ChatModel = inner): CachingChatModel {
    return new CachingChatModel(wrapped, {
      dir,
      model: 'm1',
      promptVersion: 'p1',
      corpusVersion: async () => Promise.resolve('c1'),
      requestSettings: { origin: 'http://localhost:8090', temperature: 0.2, maxTokens: 100 },
      ...overrides,
    });
  }

  it('should replay the identical request from disk without calling the model', async () => {
    const model = cache();

    const first = await collect(model.stream(MESSAGES));
    const second = await collect(model.stream(MESSAGES));

    expect(first.some((event) => event.type === 'usage')).toBe(true);
    // a hit costs no tokens: the usage event is not replayed
    expect(second).toEqual(first.filter((event) => event.type !== 'usage'));
    expect(upstream).toHaveBeenCalledTimes(1);
    expect([model.hits, model.misses]).toEqual([1, 1]);
    expect(filesIn(dir)).toHaveLength(1);
  });

  it('should survive a new instance (it is on disk)', async () => {
    await collect(cache().stream(MESSAGES));
    await collect(cache().stream(MESSAGES));

    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<ConstructorParameters<typeof CachingChatModel>[1]>, ChatMessage[]]>([
    ['the model', { model: 'm2' }, MESSAGES],
    ['the prompt version', { promptVersion: 'p2' }, MESSAGES],
    ['the Corpus version', { corpusVersion: async () => Promise.resolve('c2') }, MESSAGES],
    ['the provider origin', { requestSettings: { origin: 'https://api.test', temperature: 0.2, maxTokens: 100 } }, MESSAGES],
    ['the temperature', { requestSettings: { origin: 'http://localhost:8090', temperature: 1.5, maxTokens: 100 } }, MESSAGES],
    ['the max tokens', { requestSettings: { origin: 'http://localhost:8090', temperature: 0.2, maxTokens: 50 } }, MESSAGES],
    [
      'the retrieved passages',
      {},
      [MESSAGES[0] as ChatMessage, { role: 'user', content: '<sources>other passage</sources> <question>SYNTHETIC q</question>' }],
    ],
  ])('should miss when %s changes', async (_name, change, messages) => {
    await collect(cache().stream(MESSAGES));
    await collect(cache(change).stream(messages));

    expect(upstream).toHaveBeenCalledTimes(2);
    expect(filesIn(dir)).toHaveLength(2);
  });

  it('should not cache failures or aborted streams', async () => {
    const failing: ChatModel = {
      // eslint-disable-next-line require-yield
      async *stream(): AsyncGenerator<ChatModelEvent> {
        await Promise.resolve();
        throw new Error('provider down');
      },
    };

    await expect(collect(cache({}, failing).stream(MESSAGES))).rejects.toThrow('provider down');

    const controller = new AbortController();
    controller.abort();
    await collect(cache().stream(MESSAGES, { signal: controller.signal }));

    expect(() => filesIn(dir)).toThrow();
  });

  it('should pass through when there is no Corpus version, and when the cache directory is unusable', async () => {
    await collect(cache({ corpusVersion: async () => Promise.resolve(undefined) }).stream(MESSAGES));
    await collect(cache({ corpusVersion: async () => Promise.resolve(undefined) }).stream(MESSAGES));

    expect(upstream).toHaveBeenCalledTimes(2);

    // a file where the directory should be: writing fails, the answer still streams
    const blocked = path.join(root, 'blocked');
    await collect(cache({ dir: blocked }).stream(MESSAGES));
    const events = await collect(cache({ dir: path.join(blocked, 'x') }).stream([{ role: 'user', content: 'other' }]));

    expect(events.filter((event) => event.type === 'delta')).toHaveLength(2);
  });

  it('should hash the messages by role and content', () => {
    expect(hashMessages(MESSAGES)).toBe(hashMessages(structuredClone(MESSAGES)));
    expect(hashMessages(MESSAGES)).not.toBe(hashMessages([...MESSAGES].reverse()));
  });
});

describe('resolveCacheSettings', () => {
  const original = process.env.NODE_ENV;

  afterAll(() => {
    process.env.NODE_ENV = original;
  });

  it('should be on only when the config enables it', () => {
    process.env.NODE_ENV = 'development';

    expect(resolveCacheSettings({ enabled: true, dir: '/tmp/x' })).toEqual({ enabled: true, dir: '/tmp/x' });
    expect(resolveCacheSettings({ enabled: false }).enabled).toBe(false);
    expect(resolveCacheSettings(undefined).enabled).toBe(false);
  });

  it('should default the directory outside the repository', () => {
    process.env.NODE_ENV = 'development';

    expect(resolveCacheSettings({ enabled: true }).dir).toMatch(/azimuth-ai[\\/]llm-cache$/);
  });

  it('should be forced off for scored runs and in production', () => {
    process.env.NODE_ENV = 'development';

    expect(resolveCacheSettings({ enabled: true }, { forceOff: true }).enabled).toBe(false);

    process.env.NODE_ENV = 'production';

    expect(resolveCacheSettings({ enabled: true }).enabled).toBe(false);
  });
});
