import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { jsLogger } from '@map-colonies/js-logger';
import type { Pool } from 'pg';
import { instanceCachingFactory, type DependencyContainer } from 'tsyringe';
import { SERVICES } from '@common/constants';
import { getConfig, initConfig, type ConfigType } from '@common/config';
import { runMigrations } from '@common/db/migrations';
import { AnswerService } from '@src/answering/answerService';
import { BudgetService } from '@src/budget/budgetService';
import { registerExternalValues } from '@src/containerConfig';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import { CorpusRepository } from '@src/corpus/corpusRepository';
import { createChatModel } from '@src/llm/chatModelFactory';
import type { InputSanitizer } from '@src/answering/inputSanitizer';
import type { ChatModel } from '@src/llm/chatModel';
import { HybridRetriever } from '@src/retrieval/hybridRetriever';
import type { SeedSetSource } from '@src/workedExamples/sources';
import type { EvalMode } from './answerEval';
import { examplesGuardProblem } from './examplesGuard';
import { SHORT_VERSION_LENGTH } from './passMarks';
import type { UsageLedger } from './usageLedger';

interface EvalContextOptions {
  /** A local azimuth-corpus.json to ingest instead of `services.corpus.url` (CORPUS_URL). */
  corpusFile?: string;
  /** Allow the `public` schema. By default the harness refuses it, so a run never touches the data of a running engine. */
  allowPublicSchema?: boolean;
  /** For the answer eval: counts every LLM request against the ledger. Scored mode forces the dev cache off. */
  chat?: { ledger: UsageLedger; mode: EvalMode };
  log?: (message: string) => void;
}

interface EvalContext {
  container: DependencyContainer;
  config: ConfigType;
  retriever: HybridRetriever;
  answerService: AnswerService;
  /**
   * The chat model the answer service and the rewriter use (counted against the daily request cap and the engine's daily token budget,
   * and cached in dev mode); the judge uses it too, so its calls are counted the same way.
   */
  chatModel: ChatModel;
  /** The engine's input sanitizer: anything the harness sends to an LLM besides the answer pipeline's own input goes through it. */
  sanitizer: InputSanitizer;
  /** Every page path (and OpenAPI path) of the ingested Corpus, to check the Seed set's expected pages against. */
  pagePaths: ReadonlySet<string>;
  ingestionId: number;
  corpusVersion: string;
  /** What the active ingestion was built with, for the benchmark record. */
  ingestion: { embeddingModel: string; chunkerVersion: number; examplesHash: string | null };
  close: () => Promise<void>;
}

/**
 * The real engine pieces without the HTTP server: config, database, embedder, ingestion, retriever and answer service, all resolved
 * from the engine's own container. It ingests the Corpus into the configured schema first (a no-op when that schema already holds this
 * Corpus version and embedding model), so the eval always measures the Corpus it names.
 */
async function createEvalContext(options: EvalContextOptions = {}): Promise<EvalContext> {
  const log = options.log ?? ((): void => undefined);
  if (options.corpusFile !== undefined) {
    process.env.CORPUS_URL = pathToFileURL(path.resolve(options.corpusFile)).href;
  }
  await initConfig(true);
  const config = getConfig();

  const db = config.get('services.db');
  if (db.schema === 'public' && options.allowPublicSchema !== true) {
    throw new Error(
      'refusing to run in the public schema, which a running engine uses: set DB_SCHEMA to a schema of your own (e.g. eval) or pass --allow-public-schema'
    );
  }
  log(`database ${db.host}:${db.port}/${db.database}, schema ${db.schema}`);

  const logger = await jsLogger({ level: 'warn' });
  let corpusVersion: string | undefined;
  const forceCacheOff = options.chat?.mode === 'scored';
  const ledger = options.chat?.ledger;
  const container = await registerExternalValues({
    logger,
    override: [
      {
        token: SERVICES.CHAT_MODEL,
        // the engine's chain ([dev cache] → daily budget → provider), with the cache forced off for scored runs and every provider request
        // (a fallback model's too) counted against the eval's daily request cap; one instance, shared by the answers, rewrites and judge
        provider: {
          useFactory: instanceCachingFactory((c): ChatModel =>
            createChatModel(config, logger, async () => Promise.resolve(corpusVersion), {
              forceCacheOff,
              usage: c.resolve(BudgetService),
              ...(ledger !== undefined ? { onAttempt: (): void => ledger.countAttempt() } : {}),
            })
          ),
        },
      },
    ],
  });
  const pool = container.resolve<Pool>(SERVICES.PG_POOL);
  const close = async (): Promise<void> => pool.end();

  try {
    // resolved here, so a refused cache directory (inside a git work tree) still closes the pool
    const chatModel = container.resolve<ChatModel>(SERVICES.CHAT_MODEL);
    await runMigrations(pool, { directory: db.migrationsPath, schema: db.schema, logger });
    if (config.get('services.corpus.url') !== undefined) {
      log('ingesting the Corpus if this schema does not hold it yet (embedding takes about a minute)');
      const result = await container.resolve(CorpusIngestionService).ingest();
      if (result.status === 'failed') {
        throw new Error('the Corpus ingestion failed', { cause: result.error });
      }
    } else {
      log('no Corpus URL (CORPUS_URL or --corpus): using the Corpus this schema already holds');
    }
    const active = await container.resolve(CorpusRepository).getActive();
    if (active === null) {
      throw new Error(`schema ${db.schema} holds no Corpus: set CORPUS_URL (or pass --corpus) to ingest one`);
    }
    corpusVersion = active.corpusVersion;
    // an ingestion made by an engine without the Seed set (or with another one) may hold examples nobody checked against it: never score it
    const exampleChunks = await pool.query<{ count: string }>(
      "SELECT count(*) AS count FROM corpus_chunks WHERE ingestion_id = $1 AND kind = 'worked_example'",
      [active.id]
    );
    const currentSeedSet = await container.resolve<SeedSetSource>(SERVICES.SEED_SET_SOURCE).load();
    const guardProblem =
      currentSeedSet === undefined
        ? undefined
        : examplesGuardProblem({
            exampleChunks: Number(exampleChunks.rows[0]?.count ?? 0),
            ingestedSeedSetHash: active.seedSetHash,
            currentSeedSetHash: currentSeedSet.hash,
          });
    if (guardProblem !== undefined) {
      throw new Error(guardProblem);
    }
    const paths = await pool.query<{ path: string }>('SELECT DISTINCT path FROM corpus_chunks WHERE ingestion_id = $1', [active.id]);
    log(`Corpus ${active.corpusVersion.slice(0, SHORT_VERSION_LENGTH)}, ${active.chunkCount} chunks, ${active.embeddingModel}`);
    return {
      container,
      config,
      retriever: container.resolve(HybridRetriever),
      answerService: container.resolve(AnswerService),
      chatModel,
      sanitizer: container.resolve<InputSanitizer>(SERVICES.INPUT_SANITIZER),
      pagePaths: new Set(paths.rows.map((row) => row.path)),
      ingestionId: active.id,
      corpusVersion: active.corpusVersion,
      ingestion: { embeddingModel: active.embeddingModel, chunkerVersion: active.chunkerVersion, examplesHash: active.examplesHash ?? null },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export { createEvalContext };
export type { EvalContext, EvalContextOptions };
