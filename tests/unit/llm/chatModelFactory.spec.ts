import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jsLogger } from '@map-colonies/js-logger';
import { describe, expect, it } from 'vitest';
import type { ConfigType } from '@common/config';
import { BudgetedChatModel } from '@src/budget/budgetedChatModel';
import type { LlmUsage } from '@src/budget/budgetService';
import { CachingChatModel } from '@src/llm/cachingChatModel';
import type { ChatModel, ChatModelEvent } from '@src/llm/chatModel';
import { createChatModel } from '@src/llm/chatModelFactory';
import { OpenAiChatModel } from '@src/llm/openAiChatModel';

function configWith(cache: { enabled: boolean; dir?: string } | undefined): ConfigType {
  const values: Record<string, unknown> = {
    'services.llm': {
      baseUrl: 'http://localhost:1/v1',
      apiKey: 'k',
      model: 'm',
      fallbackModels: ['f'],
      timeoutMs: 1000,
      maxTokens: 10,
      temperature: 0,
    },
    'services.llmCache': cache,
  };
  return { get: (key: string) => values[key] } as unknown as ConfigType;
}

describe('createChatModel', () => {
  const corpusVersion = async (): Promise<string | undefined> => Promise.resolve('c1');

  it('should return the plain client when the cache is not enabled', async () => {
    const model = createChatModel(configWith({ enabled: false }), await jsLogger({ enabled: false }), corpusVersion);

    expect(model).toBeInstanceOf(OpenAiChatModel);
  });

  it('should wrap the client in the cache when enabled, and force it off for scored runs', async () => {
    const config = configWith({ enabled: true, dir: '/tmp/azimuth-factory-test' });
    const logger = await jsLogger({ enabled: false });
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    try {
      expect(createChatModel(config, logger, corpusVersion)).toBeInstanceOf(CachingChatModel);
      expect(createChatModel(config, logger, corpusVersion, { forceCacheOff: true })).toBeInstanceOf(OpenAiChatModel);
    } finally {
      process.env.NODE_ENV = original;
    }
  });

  it('should refuse an enabled cache directory inside a git work tree', () => {
    const config = configWith({ enabled: true, dir: path.join(process.cwd(), 'llm-cache-test') });
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    try {
      expect(() => createChatModel(config, { warn: () => undefined } as never, corpusVersion)).toThrow(/inside the git work tree/);
    } finally {
      process.env.NODE_ENV = original;
    }
  });

  describe('with the daily budget', () => {
    /** A provider client that answers every call, reporting 10 + 5 tokens, and counts the calls that reached it. */
    function provider(): ChatModel & { calls: number } {
      return {
        calls: 0,
        async *stream(): AsyncGenerator<ChatModelEvent> {
          this.calls++;
          await Promise.resolve();
          yield { type: 'start', model: 'm' };
          yield { type: 'delta', text: 'answer [1]' };
          yield { type: 'usage', model: 'm', promptTokens: 10, completionTokens: 5 };
        },
      };
    }

    async function drain(model: ChatModel): Promise<ChatModelEvent[]> {
      const events: ChatModelEvent[] = [];
      for await (const event of model.stream([{ role: 'user', content: 'q' }])) {
        events.push(event);
      }
      return events;
    }

    it('should count the calls of the given client when the cache is off', async () => {
      const recorded: LlmUsage[] = [];
      const client = provider();
      const model = createChatModel(configWith({ enabled: false }), await jsLogger({ enabled: false }), corpusVersion, {
        client,
        usage: { record: async (usage) => Promise.resolve(void recorded.push(usage)) },
      });

      expect(model).toBeInstanceOf(BudgetedChatModel);

      await drain(model);
      await drain(model);

      expect(client.calls).toBe(2);
      expect(recorded).toEqual([
        { promptTokens: 10, completionTokens: 5, estimated: false },
        { promptTokens: 10, completionTokens: 5, estimated: false },
      ]);
    });

    it('should put the cache outside the budget: a miss is counted once, a hit costs nothing and reports no usage', async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'azimuth-factory-budget-'));
      const original = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      const recorded: LlmUsage[] = [];
      const client = provider();

      try {
        const model = createChatModel(configWith({ enabled: true, dir }), await jsLogger({ enabled: false }), corpusVersion, {
          client,
          usage: { record: async (usage) => Promise.resolve(void recorded.push(usage)) },
        });

        expect(model).toBeInstanceOf(CachingChatModel);

        const miss = await drain(model);
        const hit = await drain(model);

        expect(client.calls).toBe(1);
        expect(recorded).toHaveLength(1);
        expect(miss.some((event) => event.type === 'usage')).toBe(true);
        expect(hit.filter((event) => event.type === 'delta')).toEqual(miss.filter((event) => event.type === 'delta'));
        expect(hit.some((event) => event.type === 'usage')).toBe(false);
      } finally {
        process.env.NODE_ENV = original;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('should keep the cache off in production even when the config enables it', async () => {
      const original = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      try {
        const model = createChatModel(
          configWith({ enabled: true, dir: '/tmp/azimuth-factory-test' }),
          await jsLogger({ enabled: false }),
          corpusVersion,
          {
            client: provider(),
            usage: { record: async () => Promise.resolve() },
          }
        );

        expect(model).toBeInstanceOf(BudgetedChatModel);
      } finally {
        process.env.NODE_ENV = original;
      }
    });
  });
});
