import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { jsLogger, type Logger } from '@map-colonies/js-logger';
import { trace } from '@opentelemetry/api';
import type { Application } from 'express';
import type { Pool } from 'pg';
import type { DependencyContainer } from 'tsyringe';
import { getApp } from '@src/app';
import { SERVICES } from '@common/constants';
import { getConfig, type ConfigType } from '@common/config';
import type { CorpusFetcher } from '@src/corpus/corpusFetcher';
import type { Embedder } from '@src/embeddings/embedder';
import type { ChatModel } from '@src/llm/chatModel';
import { OpenAiChatModel, type OpenAiChatModelOptions } from '@src/llm/openAiChatModel';
import type { SeedSetSource, WorkedExamplesSource } from '@src/workedExamples/sources';
import { LIMITS_SERVICES, type Clock } from '@src/limits/tokens';
import { createFakeLlmServer, type FakeLlmStats } from '../../../scripts/fake-llm/server.mjs';

/** The real config with some values replaced by their path. */
function overrideConfig(overrides: Record<string, unknown>): ConfigType {
  const real = getConfig();
  return new Proxy(real, {
    get: (target, property, receiver): unknown =>
      property === 'get'
        ? (path: string): unknown => (path in overrides ? overrides[path] : (target.get as (path: string) => unknown)(path))
        : Reflect.get(target, property, receiver),
  });
}

interface EngineDependencies {
  pool: Pool;
  fetcher: CorpusFetcher;
  embedder: Embedder;
  /** The raw LLM; the engine wraps it so its usage counts against the daily budget, as in production. */
  chatModel: ChatModel;
  /** Replaces the silent logger, e.g. with a capturing one. */
  logger?: Logger;
  /** Values of the real config to replace, by config path (for example `services.handoff`). */
  configOverrides?: Record<string, unknown>;
  /** Replaces the Worked examples source (none by default). */
  workedExamples?: WorkedExamplesSource;
  /** Replaces the Seed set source (none by default). */
  seedSet?: SeedSetSource;
  /** The clock of the budget and the per IP limit, to move through UTC days. */
  clock?: Clock;
}

/** The real app (routes, middlewares, answering) on test doubles for the database schema, corpus, embeddings and LLM. */
async function buildEngine(dependencies: EngineDependencies): Promise<{ app: Application; container: DependencyContainer }> {
  const [app, container] = await getApp({
    override: [
      { token: SERVICES.LOGGER, provider: { useValue: dependencies.logger ?? (await jsLogger({ enabled: false })) } },
      { token: SERVICES.TRACER, provider: { useValue: trace.getTracer('testTracer') } },
      { token: SERVICES.PG_POOL, provider: { useValue: dependencies.pool } },
      { token: SERVICES.CORPUS_FETCHER, provider: { useValue: dependencies.fetcher } },
      { token: SERVICES.EMBEDDER, provider: { useValue: dependencies.embedder } },
      { token: LIMITS_SERVICES.LLM_CLIENT, provider: { useValue: dependencies.chatModel } },
      ...(dependencies.configOverrides !== undefined
        ? [{ token: SERVICES.CONFIG, provider: { useValue: overrideConfig(dependencies.configOverrides) } }]
        : []),
      ...(dependencies.workedExamples !== undefined
        ? [{ token: SERVICES.WORKED_EXAMPLES_SOURCE, provider: { useValue: dependencies.workedExamples } }]
        : []),
      ...(dependencies.seedSet !== undefined ? [{ token: SERVICES.SEED_SET_SOURCE, provider: { useValue: dependencies.seedSet } }] : []),
      ...(dependencies.clock !== undefined ? [{ token: LIMITS_SERVICES.CLOCK, provider: { useValue: dependencies.clock } }] : []),
    ],
    useChild: true,
  });
  return { app, container };
}

export interface FakeLlm {
  baseUrl: string;
  stats: FakeLlmStats;
  /** An engine chat model on this fake LLM; `model` defaults to fake-model. */
  chatModel: (options?: Partial<OpenAiChatModelOptions>) => OpenAiChatModel;
  close: () => Promise<void>;
}

/** Starts scripts/fake-llm on a free port. */
export async function startFakeLlm(tokenDelayMs = 0): Promise<FakeLlm> {
  const stats: FakeLlmStats = { completions: 0, aborted: 0, requestBodies: [] };
  const server: Server = createFakeLlmServer({ tokenDelayMs, stats });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://localhost:${(server.address() as AddressInfo).port}/v1`;
  return {
    baseUrl,
    stats,
    chatModel: (options = {}): OpenAiChatModel =>
      new OpenAiChatModel({ ...getConfig().get('services.llm'), baseUrl, apiKey: 'fake-llm-key', model: 'fake-model', ...options }),
    close: async (): Promise<void> => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export { buildEngine };
export type { EngineDependencies };
