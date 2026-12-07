import { getOtelMixin } from '@map-colonies/tracing-utils';
import { trace } from '@opentelemetry/api';
import { Registry } from 'prom-client';
import type { DependencyContainer } from 'tsyringe/dist/typings/types';
import { jsLogger, type Logger } from '@map-colonies/js-logger';
import type { RequestHandler } from 'express';
import { instanceCachingFactory } from 'tsyringe';
import { type InjectionObject, registerDependencies } from '@common/dependencyRegistration';
import { SERVICES, SERVICE_NAME } from '@common/constants';
import type { ConfigType } from '@common/config';
import { getTracing } from '@common/tracing';
import { createPool } from '@common/db/pool';
import { AppMetrics } from '@common/metrics';
import { healthRouterFactory, HEALTH_ROUTER_SYMBOL } from './health/routes/healthRouter';
import { chatRouterFactory, CHAT_ROUTER_SYMBOL } from './chat/chatRouter';
import { a2aRouterFactory, A2A_ROUTER_SYMBOL } from './a2a/a2aRouter';
import { getConfig } from './common/config';
import { MissingCorpusFetcher, UrlCorpusFetcher } from './corpus/corpusFetcher';
import { ActiveCorpus } from './corpus/activeCorpus';
import { CorpusIngestionService } from './corpus/corpusIngestionService';
import { NoSeedSetSource, FileSeedSetSource, NoWorkedExamplesSource, UrlWorkedExamplesSource } from './workedExamples/sources';
import { SEED_SET_ENV } from './eval/seedSet';
import { QaLogPurger } from './qaLog/qaLogPurger';
import { ConversationPurger } from './conversations/conversationPurger';
import { TransformersEmbedder } from './embeddings/transformersEmbedder';
import { OpenAiChatModel } from './llm/openAiChatModel';
import { createChatModel } from './llm/chatModelFactory';
import { CorpusRepository } from './corpus/corpusRepository';
import { PgKeywordIndex, PgVectorIndex } from './retrieval/pgIndexes';
import { redactCredentials } from './redaction';
import type { InputSanitizer } from './answering/inputSanitizer';
import { BudgetService } from './budget/budgetService';
import { AnswerGuard } from './limits/answerGuard';
import { IpRateLimiter } from './limits/ipRateLimiter';
import { ipRateLimitMiddleware } from './limits/ipRateLimitMiddleware';
import { LimitsMetrics } from './limits/limitsMetrics';
import { LIMITS_SERVICES, systemClock, type Clock } from './limits/tokens';
import type { ChatModel } from './llm/chatModel';

export interface RegisterOptions {
  override?: InjectionObject<unknown>[];
  useChild?: boolean;
  /** Replaces the logger built from the config, e.g. a quiet one for CLIs. */
  logger?: Logger;
}

export const registerExternalValues = async (options?: RegisterOptions): Promise<DependencyContainer> => {
  const configInstance = getConfig();

  const loggerConfig = configInstance.get('telemetry.logger');

  const logger = options?.logger ?? (await jsLogger({ ...loggerConfig, mixin: getOtelMixin() }));

  const tracer = trace.getTracer(SERVICE_NAME);
  const metricsRegistry = new Registry();
  configInstance.initializeMetrics(metricsRegistry);

  const pool = createPool(configInstance.get('services.db'), logger);

  const corpusConfig = configInstance.get('services.corpus');
  const embeddingsConfig = configInstance.get('services.embeddings');
  const workedExamplesConfig = configInstance.get('services.workedExamples');

  const dependencies: InjectionObject<unknown>[] = [
    { token: SERVICES.CONFIG, provider: { useValue: configInstance } },
    { token: SERVICES.LOGGER, provider: { useValue: logger } },
    { token: SERVICES.TRACER, provider: { useValue: tracer } },
    { token: SERVICES.METRICS, provider: { useValue: metricsRegistry } },
    // the pool connects lazily, so registering it never needs a reachable database
    { token: SERVICES.PG_POOL, provider: { useValue: pool } },
    { token: SERVICES.APP_METRICS, provider: { useValue: new AppMetrics(metricsRegistry) } },
    {
      token: SERVICES.EMBEDDER,
      // loads the model lazily, on the first ingestion or question
      provider: { useValue: new TransformersEmbedder(embeddingsConfig, logger) },
    },
    {
      token: SERVICES.CORPUS_FETCHER,
      provider: {
        useValue: corpusConfig.url !== undefined ? new UrlCorpusFetcher(corpusConfig.url, corpusConfig.fetchTimeoutMs) : new MissingCorpusFetcher(),
      },
    },
    {
      token: SERVICES.WORKED_EXAMPLES_SOURCE,
      provider: {
        useValue:
          workedExamplesConfig.url !== undefined
            ? new UrlWorkedExamplesSource(workedExamplesConfig.url, workedExamplesConfig.fetchTimeoutMs)
            : new NoWorkedExamplesSource(),
      },
    },
    {
      // the Seed set only keeps overlapping Worked examples out: read when AZIMUTH_SEED_SET names one
      token: SERVICES.SEED_SET_SOURCE,
      provider: { useValue: (process.env[SEED_SET_ENV] ?? '').trim() !== '' ? new FileSeedSetSource() : new NoSeedSetSource() },
    },
    { token: SERVICES.VECTOR_INDEX, provider: { useClass: PgVectorIndex } },
    { token: SERVICES.KEYWORD_INDEX, provider: { useClass: PgKeywordIndex } },
    { token: LIMITS_SERVICES.CLOCK, provider: { useValue: systemClock } },
    { token: LIMITS_SERVICES.LLM_CLIENT, provider: { useValue: new OpenAiChatModel(configInstance.get('services.llm'), logger) } },
    {
      // [dev response cache] → [daily budget] → LLM client: every call that reaches the provider, whoever makes it (answer, rewrite),
      // counts against the daily budget, and a dev cache hit (services.llmCache, development only) costs nothing. One instance per
      // container, so the answer service and the rewriter share it.
      token: SERVICES.CHAT_MODEL,
      provider: {
        useFactory: instanceCachingFactory((c): ChatModel =>
          createChatModel(
            c.resolve<ConfigType>(SERVICES.CONFIG),
            logger,
            async () => (await c.resolve(CorpusRepository).getActive())?.corpusVersion,
            {
              client: c.resolve<ChatModel>(LIMITS_SERVICES.LLM_CLIENT),
              usage: c.resolve(BudgetService),
            }
          )
        ),
      },
    },
    {
      token: LIMITS_SERVICES.IP_RATE_LIMIT_MIDDLEWARE,
      provider: {
        useFactory: (c): RequestHandler => {
          const config = c.resolve<ConfigType>(SERVICES.CONFIG);
          const limiter = new IpRateLimiter(config.get('services.limits.ipRateLimit'), c.resolve<Clock>(LIMITS_SERVICES.CLOCK));
          return ipRateLimitMiddleware(config, limiter, c.resolve(LimitsMetrics));
        },
      },
    },
    // the credential removal every incoming message goes through, once, at the start of AnswerService.answer
    { token: SERVICES.INPUT_SANITIZER, provider: { useValue: { sanitize: redactCredentials } satisfies InputSanitizer } },
    { token: HEALTH_ROUTER_SYMBOL, provider: { useFactory: healthRouterFactory } },
    { token: CHAT_ROUTER_SYMBOL, provider: { useFactory: chatRouterFactory } },
    { token: A2A_ROUTER_SYMBOL, provider: { useFactory: a2aRouterFactory } },
    {
      token: 'onSignal',
      provider: {
        useValue: async (): Promise<void> => {
          container.resolve(CorpusIngestionService).stop();
          container.resolve(QaLogPurger).stop();
          container.resolve(ConversationPurger).stop();
          await Promise.all([getTracing().stop(), pool.end()]);
        },
      },
    },
  ];

  const container = registerDependencies(dependencies, options?.override, options?.useChild);
  // one ingestion service per container, shared by the startup, the poll loop and the shutdown hook
  container.registerSingleton(ActiveCorpus);
  container.registerSingleton(CorpusIngestionService);
  container.registerSingleton(QaLogPurger);
  container.registerSingleton(ConversationPurger);
  // one budget, one concurrency counter and one set of metrics per container: replicas are separate containers sharing the database
  container.registerSingleton(BudgetService);
  container.registerSingleton(LimitsMetrics);
  container.registerSingleton(AnswerGuard);
  return Promise.resolve(container);
};
