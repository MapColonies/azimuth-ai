import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import type { AppMetrics } from '@common/metrics';
import type { Embedder } from '@src/embeddings/embedder';
import { WorkedExamplesService, type WorkedExamplesInput, type WorkedExamplesReport } from '@src/workedExamples/workedExamplesService';
import { CHUNKER_VERSION, chunkCorpus, type Chunk } from './chunking/chunker';
import { ActiveCorpus } from './activeCorpus';
import type { CorpusFetcher } from './corpusFetcher';
import { CorpusRepository, type ActiveIngestion, type EmbeddedChunk, type IngestionFingerprint } from './corpusRepository';
import type { AzimuthCorpus } from './types';

type IngestionResult =
  | { status: 'ingested'; corpusVersion: string; chunks: number; durationMs: number; workedExamples?: WorkedExamplesReport }
  | { status: 'unchanged'; corpusVersion: string }
  | { status: 'locked' }
  | { status: 'failed'; error: unknown };

function sameFingerprint(a: IngestionFingerprint, b: IngestionFingerprint): boolean {
  return (
    a.corpusVersion === b.corpusVersion &&
    a.embeddingModel === b.embeddingModel &&
    a.embeddingDimensions === b.embeddingDimensions &&
    a.chunkerVersion === b.chunkerVersion &&
    (a.examplesHash ?? null) === (b.examplesHash ?? null) &&
    (a.seedSetHash ?? null) === (b.seedSetHash ?? null)
  );
}

/** Same corpus chunks (version, model, chunking); only the Worked examples differ. The stored corpus chunks can be reused. */
function sameCorpusChunks(a: IngestionFingerprint, b: IngestionFingerprint): boolean {
  return sameFingerprint({ ...a, examplesHash: null, seedSetHash: null }, { ...b, examplesHash: null, seedSetHash: null });
}

/**
 * Keeps the stored corpus in sync with the published one: fetch → chunk → embed → store → atomic swap. It re-ingests only when the
 * corpus version, the embedding model (id or dimensions), the chunking rules, the content of the Worked examples file or of the Seed set
 * they are checked against changed. When only the Worked examples changed, the corpus chunks are copied, not embedded again. Runs at
 * startup and then every poll interval.
 */
@injectable()
class CorpusIngestionService {
  private timer?: NodeJS.Timeout;
  private running?: Promise<IngestionResult>;
  private stopped = false;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(SERVICES.EMBEDDER) private readonly embedder: Embedder,
    @inject(SERVICES.CORPUS_FETCHER) private readonly fetcher: CorpusFetcher,
    @inject(SERVICES.APP_METRICS) private readonly metrics: AppMetrics,
    @inject(CorpusRepository) private readonly repository: CorpusRepository,
    @inject(ActiveCorpus) private readonly activeCorpus: ActiveCorpus,
    @inject(WorkedExamplesService) private readonly workedExamples: WorkedExamplesService
  ) {}

  /** Starts ingesting in the background now, then every `services.corpus.pollIntervalMs`. Never throws. */
  public start(): void {
    this.stopped = false;
    const pollIntervalMs = this.config.get('services.corpus.pollIntervalMs');
    const tick = (): void => {
      void this.ingest().finally(() => {
        if (!this.stopped) {
          this.timer = setTimeout(tick, pollIntervalMs);
          // a pending poll must not keep the process alive on shutdown
          this.timer.unref();
        }
      });
    };
    this.logger.info({ msg: 'corpus ingestion scheduled', source: this.fetcher.location, pollIntervalMs });
    tick();
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** One ingestion run; concurrent calls share the run in progress. Never throws, the result says what happened. */
  public async ingest(): Promise<IngestionResult> {
    this.running ??= this.runIngestion().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async runIngestion(): Promise<IngestionResult> {
    const startedAt = performance.now();
    let result: IngestionResult;
    try {
      const corpus = await this.fetcher.fetch();
      result = await this.syncCorpus(corpus, await this.loadWorkedExamples(), startedAt);
    } catch (error) {
      // the previously active corpus (if any) keeps serving
      this.logger.error({ msg: 'corpus ingestion failed', source: this.fetcher.location, err: error });
      result = { status: 'failed', error };
    }
    this.metrics.ingestions.inc({ result: result.status });
    return result;
  }

  /**
   * The Worked examples file (and Seed set) as they are now; `undefined` when none is configured. When they are configured but cannot be
   * loaded (unreachable, not a Worked examples file, an unreadable Seed set) the run fails and the active ingestion keeps serving, so
   * that a Seed set that cannot be checked never lets an overlapping example in. Only without any active ingestion the Corpus goes
   * ahead without examples (they are optional), and the next poll adds them once they load.
   */
  private async loadWorkedExamples(): Promise<WorkedExamplesInput | undefined> {
    try {
      return await this.workedExamples.load();
    } catch (error) {
      if ((await this.repository.getActive()) !== null) {
        throw error;
      }
      this.logger.error({ msg: 'worked examples could not be loaded, ingesting the corpus without them', err: error });
      return undefined;
    }
  }

  private fingerprintOf(corpus: AzimuthCorpus, examples: WorkedExamplesInput | undefined): IngestionFingerprint {
    return {
      corpusVersion: corpus.version,
      embeddingModel: this.embedder.modelId,
      embeddingDimensions: this.embedder.dimensions,
      chunkerVersion: CHUNKER_VERSION,
      examplesHash: examples?.file.hash ?? null,
      seedSetHash: examples?.seedSet?.hash ?? null,
    };
  }

  private async syncCorpus(corpus: AzimuthCorpus, examples: WorkedExamplesInput | undefined, startedAt: number): Promise<IngestionResult> {
    const fingerprint = this.fingerprintOf(corpus, examples);
    const active = await this.repository.getActive();
    if (active !== null && sameFingerprint(active, fingerprint)) {
      this.metrics.corpusChunks.set(active.chunkCount);
      this.activeCorpus.publish(corpus);
      this.logger.info({ msg: 'corpus unchanged, skipping ingestion', corpusVersion: corpus.version, chunks: active.chunkCount });
      return { status: 'unchanged', corpusVersion: corpus.version };
    }

    const locked = await this.repository.withIngestionLock(async () => {
      // another replica may have ingested it while this one was fetching
      const current = await this.repository.getActive();
      if (current !== null && sameFingerprint(current, fingerprint)) {
        this.activeCorpus.publish(corpus);
        return { status: 'unchanged' as const, corpusVersion: corpus.version };
      }
      this.logger.info({
        msg: 'ingesting corpus',
        corpusVersion: corpus.version,
        previousVersion: current?.corpusVersion ?? null,
        reason: current === null ? 'no active corpus' : describeChange(current, fingerprint),
        pages: corpus.pages.length,
        openapiSpecs: corpus.openapi.length,
      });
      return this.store(corpus, examples, fingerprint, current, startedAt);
    });

    if (!locked.acquired) {
      this.logger.info({ msg: 'another process is ingesting the corpus, skipping', corpusVersion: corpus.version });
      return { status: 'locked' };
    }
    return locked.result;
  }

  private async store(
    corpus: AzimuthCorpus,
    examples: WorkedExamplesInput | undefined,
    fingerprint: IngestionFingerprint,
    previous: ActiveIngestion | null,
    startedAt: number
  ): Promise<IngestionResult> {
    const abandoned = await this.repository.deleteAbandoned();
    if (abandoned > 0) {
      this.logger.warn({ msg: 'removed ingestions abandoned by an earlier run', count: abandoned });
    }

    const counter = await this.embedder.getTokenCounter();
    const chunkingOptions = {
      maxTokens: this.config.get('services.corpus.chunkMaxTokens'),
      overlapTokens: this.config.get('services.corpus.chunkOverlapTokens'),
    };
    const ingestionId = await this.repository.createLoading(fingerprint);

    let corpusChunks: number;
    let chunkMs = 0;
    let embedMs = 0;
    if (previous !== null && sameCorpusChunks(previous, fingerprint)) {
      // only the Worked examples (or the Seed set they are checked against) changed: reuse the embedded corpus chunks
      corpusChunks = await this.repository.copyCorpusChunks(previous.id, ingestionId);
    } else {
      const chunkStartedAt = performance.now();
      const chunks = chunkCorpus(corpus, counter, chunkingOptions);
      chunkMs = performance.now() - chunkStartedAt;
      embedMs = await this.embedAndInsert(ingestionId, chunks);
      corpusChunks = chunks.length;
    }

    // the Worked examples are chunked after the corpus, so their ordinals follow it
    let workedExamples: WorkedExamplesReport | undefined;
    let totalChunks = corpusChunks;
    if (examples !== undefined) {
      const built = await this.workedExamples.build(examples, corpus, counter, chunkingOptions);
      const exampleChunks = built.chunks.map((chunk, i) => ({ ...chunk, ordinal: corpusChunks + i }));
      embedMs += await this.embedAndInsert(ingestionId, exampleChunks);
      totalChunks += exampleChunks.length;
      workedExamples = built.report;
    }

    await this.repository.activate(ingestionId, totalChunks);
    const retired = await this.repository.deleteRetired();
    this.metrics.corpusChunks.set(totalChunks);
    this.activeCorpus.publish(corpus);

    const durationMs = Math.round(performance.now() - startedAt);
    this.logger.info({
      msg: 'corpus ingested',
      corpusVersion: corpus.version,
      ingestionId,
      chunks: totalChunks,
      workedExampleChunks: totalChunks - corpusChunks,
      corpusChunksReused: previous !== null && sameCorpusChunks(previous, fingerprint),
      embeddingModel: fingerprint.embeddingModel,
      chunkMs: Math.round(chunkMs),
      embedMs: Math.round(embedMs),
      durationMs,
      retiredIngestions: retired,
    });
    return {
      status: 'ingested',
      corpusVersion: corpus.version,
      chunks: totalChunks,
      durationMs,
      ...(workedExamples !== undefined ? { workedExamples } : {}),
    };
  }

  /** Embeds `chunks` in batches and writes them to the ingestion; returns the milliseconds it took. */
  private async embedAndInsert(ingestionId: number, chunks: readonly Chunk[]): Promise<number> {
    const batchSize = this.config.get('services.corpus.embedBatchSize');
    const startedAt = performance.now();
    for (let start = 0; start < chunks.length; start += batchSize) {
      const batch = chunks.slice(start, start + batchSize);
      const embeddings = await this.embedder.embedPassages(batch.map((chunk) => chunk.content));
      const embedded: EmbeddedChunk[] = batch.map((chunk, i) => ({ ...chunk, embedding: embeddings[i] as number[] }));
      await this.repository.insertChunks(ingestionId, embedded);
    }
    return performance.now() - startedAt;
  }
}

function describeChange(current: IngestionFingerprint, next: IngestionFingerprint): string {
  if (current.corpusVersion !== next.corpusVersion) {
    return 'corpus version changed';
  }
  if (current.embeddingModel !== next.embeddingModel || current.embeddingDimensions !== next.embeddingDimensions) {
    return 'embedding model changed';
  }
  if (current.chunkerVersion !== next.chunkerVersion) {
    return 'chunker version changed';
  }
  return (current.examplesHash ?? null) !== (next.examplesHash ?? null) ? 'worked examples changed' : 'seed set changed';
}

export { CorpusIngestionService };
export type { IngestionResult };
