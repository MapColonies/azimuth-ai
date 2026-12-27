import { describe, beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import type { DependencyContainer } from 'tsyringe';
import { initConfig } from '@common/config';
import { ActiveCorpus } from '@src/corpus/activeCorpus';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import { CorpusRepository } from '@src/corpus/corpusRepository';
import type { CorpusFetcher } from '@src/corpus/corpusFetcher';
import { HybridRetriever } from '@src/retrieval/hybridRetriever';
import { HashingEmbedder, InMemoryCorpusFetcher, loadFixtureCorpus } from '../../helpers/fakes';
import { createMigratedSchema, type TestSchema } from '../helpers/db';
import { buildEngine, startFakeLlm, type FakeLlm } from '../helpers/engine';

describe('corpus ingestion', function () {
  let schema: TestSchema;
  let llm: FakeLlm;

  beforeAll(async function () {
    await initConfig(true);
    llm = await startFakeLlm();
  });

  beforeEach(async function () {
    schema = await createMigratedSchema('ingestion_test');
    return async (): Promise<void> => schema.drop();
  });

  afterAll(async function () {
    await llm.close();
  });

  async function engine(fetcher: CorpusFetcher, embedder = new HashingEmbedder()): Promise<DependencyContainer> {
    const { container } = await buildEngine({ pool: schema.pool, fetcher, embedder, chatModel: llm.chatModel() });
    return container;
  }

  async function ingestionRows(): Promise<{ status: string; corpusVersion: string; chunkCount: number }[]> {
    const { rows } = await schema.pool.query<{ status: string; corpusVersion: string; chunkCount: number }>(
      'SELECT status, corpus_version AS "corpusVersion", chunk_count AS "chunkCount" FROM corpus_ingestions ORDER BY id'
    );
    return rows;
  }

  async function chunkCount(): Promise<number> {
    const { rows } = await schema.pool.query<{ count: string }>('SELECT count(*) AS count FROM corpus_chunks');
    return Number(rows[0]?.count);
  }

  it('should hand the Corpus over once it is the active one, also when it was already ingested', async function () {
    const container = await engine(new InMemoryCorpusFetcher(loadFixtureCorpus()));
    const active = container.resolve(ActiveCorpus);

    expect(active.of('fixture-v1')).toBeUndefined();

    await container.resolve(CorpusIngestionService).ingest();

    expect(active.of('fixture-v1')?.corpus.version).toBe('fixture-v1');
    expect(active.of('another-version')).toBeUndefined();

    // a restart on the same database: nothing to ingest, but the Corpus is handed over all the same
    const restarted = await engine(new InMemoryCorpusFetcher(loadFixtureCorpus()));
    await restarted.resolve(CorpusIngestionService).ingest();

    expect(restarted.resolve(ActiveCorpus).of('fixture-v1')?.corpus.version).toBe('fixture-v1');
  });

  it('should chunk, embed and store the corpus, then skip it while nothing changed, also after a restart', async function () {
    const embedder = new HashingEmbedder();
    const container = await engine(new InMemoryCorpusFetcher(loadFixtureCorpus()), embedder);
    const service = container.resolve(CorpusIngestionService);

    const first = await service.ingest();
    const embeddedAfterFirst = embedder.embedCalls;
    const second = await service.ingest();
    // a restart: a new process with a new service on the same database
    const restartedEmbedder = new HashingEmbedder();
    const restarted = await (
      await engine(new InMemoryCorpusFetcher(loadFixtureCorpus()), restartedEmbedder)
    )
      .resolve(CorpusIngestionService)
      .ingest();

    expect(first).toMatchObject({ status: 'ingested', corpusVersion: 'fixture-v1', chunks: 6 });
    expect(embeddedAfterFirst).toBe(6);
    expect(second).toEqual({ status: 'unchanged', corpusVersion: 'fixture-v1' });
    expect(restarted).toEqual({ status: 'unchanged', corpusVersion: 'fixture-v1' });
    expect(embedder.embedCalls).toBe(6);
    expect(restartedEmbedder.embedCalls).toBe(0);
    await expect(ingestionRows()).resolves.toEqual([{ status: 'active', corpusVersion: 'fixture-v1', chunkCount: 6 }]);
    await expect(container.resolve(CorpusRepository).getActive()).resolves.toMatchObject({
      corpusVersion: 'fixture-v1',
      embeddingModel: 'test/hashing-embedder',
      embeddingDimensions: 2048,
      chunkerVersion: 1,
      chunkCount: 6,
    });
  });

  it('should swap to a new corpus version atomically and delete the old chunks', async function () {
    const fetcher = new InMemoryCorpusFetcher(loadFixtureCorpus());
    const container = await engine(fetcher);
    const service = container.resolve(CorpusIngestionService);
    await service.ingest();
    const { rows: oldIds } = await schema.pool.query<{ id: string }>('SELECT id FROM corpus_chunks');

    const next = loadFixtureCorpus();
    next.version = 'fixture-v2';
    next.pages[2]!.sections[0]!.blocks = [{ type: 'text', text: 'Valhalla computes isochrones around a location.' }];
    fetcher.corpus = next;
    const result = await service.ingest();

    expect(result).toMatchObject({ status: 'ingested', corpusVersion: 'fixture-v2', chunks: 6 });
    await expect(ingestionRows()).resolves.toEqual([{ status: 'active', corpusVersion: 'fixture-v2', chunkCount: 6 }]);
    await expect(chunkCount()).resolves.toBe(6);

    const { rows: stale } = await schema.pool.query('SELECT 1 FROM corpus_chunks WHERE id = ANY($1::bigint[])', [oldIds.map((row) => row.id)]);

    expect(stale).toHaveLength(0);

    const active = await container.resolve(CorpusRepository).getActive();
    const retrieval = await container.resolve(HybridRetriever).retrieve(active!.id, 'valhalla isochrones');

    expect(retrieval.sources[0]?.url).toBe(
      'https://portal.test/developer-portal/docs/MapColonies/openstreetmap/osm-carto/osm-carto-symbols#amenities'
    );
  });

  it('should re-ingest when the embedding model changes, even for the same corpus version', async function () {
    const fetcher = new InMemoryCorpusFetcher(loadFixtureCorpus());
    await (await engine(fetcher)).resolve(CorpusIngestionService).ingest();

    const result = await (await engine(fetcher, new HashingEmbedder('test/other-model', 1024))).resolve(CorpusIngestionService).ingest();

    expect(result).toMatchObject({ status: 'ingested', corpusVersion: 'fixture-v1' });
    await expect(ingestionRows()).resolves.toHaveLength(1);
  });

  it('should keep serving the active corpus when fetching or validating a new one fails', async function () {
    const fetcher = new InMemoryCorpusFetcher(loadFixtureCorpus());
    const service = (await engine(fetcher)).resolve(CorpusIngestionService);
    await service.ingest();

    const failing = (await engine({ location: 'broken', fetch: async () => Promise.reject(new Error('HTTP 500')) })).resolve(CorpusIngestionService);
    const failed = await failing.ingest();

    expect(failed).toMatchObject({ status: 'failed' });
    await expect(ingestionRows()).resolves.toEqual([{ status: 'active', corpusVersion: 'fixture-v1', chunkCount: 6 }]);
  });

  it('should skip while another process holds the ingestion lock, and clean up abandoned ingestions later', async function () {
    const container = await engine(new InMemoryCorpusFetcher(loadFixtureCorpus()));
    const repository = container.resolve(CorpusRepository);
    await repository.createLoading({ corpusVersion: 'crashed', embeddingModel: 'm', embeddingDimensions: 1, chunkerVersion: 1 });

    let lockedResult: unknown;
    await repository.withIngestionLock(async () => {
      lockedResult = await container.resolve(CorpusIngestionService).ingest();
    });
    const after = await container.resolve(CorpusIngestionService).ingest();

    expect(lockedResult).toEqual({ status: 'locked' });
    expect(after).toMatchObject({ status: 'ingested' });
    await expect(ingestionRows()).resolves.toEqual([{ status: 'active', corpusVersion: 'fixture-v1', chunkCount: 6 }]);
  });

  it('should share one run between concurrent calls, and ingest in the background once started', async function () {
    const service = (await engine(new InMemoryCorpusFetcher(loadFixtureCorpus()))).resolve(CorpusIngestionService);

    const [a, b] = await Promise.all([service.ingest(), service.ingest()]);

    expect(a).toBe(b);

    await schema.pool.query('DELETE FROM corpus_ingestions');
    service.start();

    await expect.poll(async () => ingestionRows(), { timeout: 5000 }).toHaveLength(1);

    service.stop();
  });
});
