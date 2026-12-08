/* eslint-disable @typescript-eslint/naming-convention -- chunk kinds are written like the stored values: worked_example */
import { describe, beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import request from 'supertest';
import type { DependencyContainer } from 'tsyringe';
import { initConfig } from '@common/config';
import { ActiveCorpus } from '@src/corpus/activeCorpus';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import { CorpusRepository } from '@src/corpus/corpusRepository';
import { HybridRetriever } from '@src/retrieval/hybridRetriever';
import { captureLogs } from '../../helpers/captureLogs';
import { parseSse } from '../../helpers/sse';
import {
  HashingEmbedder,
  InMemoryCorpusFetcher,
  InMemorySeedSetSource,
  InMemoryWorkedExamplesSource,
  loadFixtureCorpus,
  loadFixtureWorkedExamples,
} from '../../helpers/fakes';
import { createMigratedSchema, type TestSchema } from '../helpers/db';
import { buildEngine, startFakeLlm, type FakeLlm } from '../helpers/engine';

const PORTAL = 'https://portal.test/developer-portal';
const ELEVATION = '/docs/MapColonies/DEM/Services/elevation';
const CATALOG = '/docs/MapColonies/Raster/services/catalog/raster-catalog-service';
// the corpus fixture has 6 chunks, the synthetic examples file two ingestible examples
const CORPUS_CHUNKS = 6;
const EXAMPLE_CHUNKS = 2;
// an example whose topic (an OGC exception code) the pages do not cover, so that it is what a similar question finds first; its page has no chunk without a
// heading, so its source is the page itself and the example is the first passage of that source
const EXCEPTION_EXAMPLE = {
  id: 'synthetic-catalog-exception',
  question: 'Why does my catalog GetRecords request fail with NoApplicableCode?',
  verifiedFix: 'NoApplicableCode means the Query names no record type. Set typeNames to mc:MCRasterRecord in the Query element.',
  linkedPage: CATALOG,
  reviewed: true,
  reviewer: 'Synthetic Reviewer',
  reviewedAt: '2026-10-29',
};
// similar to the question of the example, not the same words
const SIMILAR_TO_CATALOG = 'NoApplicableCode on the catalog, how do I fix it?';

function jsonl(...entries: Record<string, unknown>[]): string {
  return ['{"format":"azimuth-worked-examples","schemaVersion":1}', ...entries.map((entry) => JSON.stringify(entry))].join('\n');
}

function example(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ex-1',
    question: 'Why does the elevation points request return zero heights for my positions?',
    verifiedFix: 'Zero heights mean the positions are outside the covered area. Check the coordinates order.',
    linkedPage: ELEVATION,
    reviewed: true,
    reviewer: 'A Reviewer',
    reviewedAt: '2026-10-29',
    ...overrides,
  };
}

describe('worked examples', function () {
  let schema: TestSchema;
  let llm: FakeLlm;
  let corpus: InMemoryCorpusFetcher;
  let examples: InMemoryWorkedExamplesSource;
  let embedder: HashingEmbedder;
  let container: DependencyContainer;
  let app: Awaited<ReturnType<typeof buildEngine>>['app'];
  let logs: ReturnType<typeof captureLogs>;

  beforeAll(async function () {
    await initConfig(true);
    llm = await startFakeLlm();
  });

  beforeEach(async function () {
    schema = await createMigratedSchema('examples_test');
    return async (): Promise<void> => schema.drop();
  });

  afterAll(async function () {
    await llm.close();
  });

  async function engine(options: { seedSet?: InMemorySeedSetSource; examplesText?: string } = {}): Promise<void> {
    corpus = new InMemoryCorpusFetcher(loadFixtureCorpus());
    examples = new InMemoryWorkedExamplesSource(options.examplesText ?? loadFixtureWorkedExamples());
    embedder = new HashingEmbedder();
    logs = captureLogs();
    ({ app, container } = await buildEngine({
      pool: schema.pool,
      fetcher: corpus,
      embedder,
      chatModel: llm.chatModel(),
      logger: logs.logger,
      workedExamples: examples,
      ...(options.seedSet !== undefined ? { seedSet: options.seedSet } : {}),
    }));
  }

  async function chunkKinds(): Promise<Record<string, number>> {
    const { rows } = await schema.pool.query<{ kind: string; count: string }>(
      `SELECT kind, count(*) AS count FROM corpus_chunks GROUP BY kind ORDER BY kind`
    );
    return Object.fromEntries(rows.map((row) => [row.kind, Number(row.count)]));
  }

  async function exampleChunkQuestions(): Promise<string[]> {
    const { rows } = await schema.pool.query<{ header: string }>(
      `SELECT split_part(content, E'\\n', 1) AS header FROM corpus_chunks WHERE kind = 'worked_example' ORDER BY ordinal`
    );
    return rows.map((row) => row.header);
  }

  it('should embed the accepted examples alongside the corpus as worked_example chunks at the linked page', async function () {
    await engine();

    const result = await container.resolve(CorpusIngestionService).ingest();

    expect(result).toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS + EXAMPLE_CHUNKS });
    expect(result.status === 'ingested' && result.workedExamples?.accepted).toEqual(['synthetic-dem-positions', 'synthetic-catalog-bbox']);
    expect(result.status === 'ingested' && result.workedExamples?.rejected.map((rejection) => rejection.reason)).toEqual([
      'invalid_format',
      'duplicate_id',
      'not_reviewed',
      'credential',
      'unknown_page',
      'unknown_anchor',
    ]);
    await expect(chunkKinds()).resolves.toEqual({ openapi: 2, page: CORPUS_CHUNKS - 2, worked_example: EXAMPLE_CHUNKS });

    const { rows } = await schema.pool.query('SELECT path, anchor, title, section, ordinal FROM corpus_chunks WHERE kind = $1 ORDER BY ordinal', [
      'worked_example',
    ]);

    expect(rows).toEqual([
      { path: ELEVATION, anchor: 'request', title: 'Elevation', section: 'Request', ordinal: CORPUS_CHUNKS },
      { path: CATALOG, anchor: null, title: 'Catalog', section: null, ordinal: CORPUS_CHUNKS + 1 },
    ]);
    await expect(container.resolve(CorpusRepository).getActive()).resolves.toMatchObject({
      chunkCount: CORPUS_CHUNKS + EXAMPLE_CHUNKS,
      examplesHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      seedSetHash: null,
    });
  });

  it('should log the rejections by id and reason, and no text of the examples', async function () {
    await engine();

    await container.resolve(CorpusIngestionService).ingest();

    const text = logs.text();

    expect(text).toContain('"exampleId":"synthetic-unknown-page"');
    expect(text).toContain('"reason":"seed_set_overlap"'.replace('seed_set_overlap', 'unknown_page'));
    expect(text).not.toContain('SYNTHETICFAKEvalue');
    expect(text).not.toContain('teleport');
  });

  it('should ingest no Worked examples, and keep the corpus unchanged, when none are configured', async function () {
    const container0 = (
      await buildEngine({
        pool: schema.pool,
        fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
        embedder: new HashingEmbedder(),
        chatModel: llm.chatModel(),
      })
    ).container;

    const result = await container0.resolve(CorpusIngestionService).ingest();

    expect(result).toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS });
    await expect(container0.resolve(CorpusRepository).getActive()).resolves.toMatchObject({ examplesHash: null, seedSetHash: null });
  });

  describe('retrieval', function () {
    beforeEach(async function () {
      await engine({ examplesText: `${loadFixtureWorkedExamples()}\n${JSON.stringify(EXCEPTION_EXAMPLE)}\n` });
      await container.resolve(CorpusIngestionService).ingest();
    });

    it('should retrieve the example for a similar question, and the source is the linked page, kind worked_example', async function () {
      const active = (await container.resolve(CorpusRepository).getActive())!;

      const result = await container.resolve(HybridRetriever).retrieve(active.id, SIMILAR_TO_CATALOG);

      expect(result.chunks[0]?.chunk).toMatchObject({ kind: 'worked_example', path: CATALOG });
      expect(result.sources[0]).toMatchObject({ title: 'Catalog', url: `${PORTAL}${CATALOG}`, kind: 'worked_example' });
      expect(result.sources[0]?.passages[0]?.content).toContain('Reviewed fix (Worked example)');
    });

    it('should search without the examples when asked to (the eval harness comparison)', async function () {
      const active = (await container.resolve(CorpusRepository).getActive())!;
      const retriever = container.resolve(HybridRetriever);

      const without = await retriever.retrieve(active.id, SIMILAR_TO_CATALOG, { includeWorkedExamples: false });
      const withExamples = await retriever.retrieve(active.id, SIMILAR_TO_CATALOG, { includeWorkedExamples: true });

      expect(without.chunks.map((item) => item.chunk.kind)).not.toContain('worked_example');
      expect(without.sources.every((source) => source.kind !== 'worked_example')).toBe(true);
      expect(withExamples.chunks.map((item) => item.chunk.kind)).toContain('worked_example');
    });

    it('should flag a page source that holds an example of the same section as worked_example, with the page url and section', async function () {
      const active = (await container.resolve(CorpusRepository).getActive())!;

      const result = await container
        .resolve(HybridRetriever)
        .retrieve(active.id, 'My points request to the elevation service answers HTTP 400 positions');
      const source = result.sources.find((entry) => entry.url === `${PORTAL}${ELEVATION}#request`);

      expect(source).toMatchObject({ title: 'Elevation', section: 'Request', kind: 'worked_example' });
      expect(source?.passages.map((passage) => passage.kind).sort()).toEqual(['page', 'worked_example']);
    });

    it('should leave the examples out of the page chunks the pasted request check reads', async function () {
      const active = (await container.resolve(CorpusRepository).getActive())!;

      const chunks = await container.resolve(CorpusRepository).findPageChunks(active.id, ELEVATION, { anchor: 'request', limit: 10 });

      expect(chunks.map((chunk) => chunk.kind)).toEqual(['page']);
    });
  });

  describe('answers', function () {
    beforeEach(async function () {
      await engine({
        examplesText: jsonl(
          EXCEPTION_EXAMPLE,
          example({
            id: 'ex-elevation',
            question: 'My points request to the elevation service answers HTTP 400 although the positions look correct',
            linkedPage: `${ELEVATION}#request`,
          })
        ),
      });
      await container.resolve(CorpusIngestionService).ingest();
    });

    async function ask(
      message: string
    ): Promise<{ sources: { id: number; title: string; url: string; kind: string }[]; text: string; done: Record<string, unknown> }> {
      const response = await request(app).post('/v1/chat').set('Content-Type', 'application/json').send(JSON.stringify({ message }));
      const events = parseSse(response.text);
      return {
        sources: (events.find((event) => event.event === 'sources')?.data as { sources: { id: number; title: string; url: string; kind: string }[] })
          .sources,
        text: events
          .filter((event) => event.event === 'text')
          .map((event) => (event.data as { delta: string }).delta)
          .join(''),
        done: events.find((event) => event.event === 'done')?.data as Record<string, unknown>,
      };
    }

    it('should use the fix of a similar example and cite the linked portal page, never the chat', async function () {
      const answer = await ask(SIMILAR_TO_CATALOG);

      expect(answer.sources[0]).toEqual({ id: 1, title: 'Catalog', url: `${PORTAL}${CATALOG}`, kind: 'worked_example' });
      // the fake LLM answers from the first passage: the verified fix of the example
      expect(answer.text).toContain('NoApplicableCode means the Query names no record type');
      expect(answer.text).toContain('[1]');
      expect(answer.done).toMatchObject({
        outcome: 'answered',
        citations: [{ id: 1, url: `${PORTAL}${CATALOG}`, kind: 'worked_example', title: 'Catalog' }],
      });

      const serialized = JSON.stringify(answer);

      expect(serialized).not.toMatch(/chat|slack|ticket/i);
      expect(serialized).not.toContain('Synthetic Reviewer');
    });

    it('should mark the passage as a reviewed fix in the prompt the LLM gets', async function () {
      llm.stats.requestBodies = [];

      await ask(SIMILAR_TO_CATALOG);

      const body = llm.stats.requestBodies.at(-1) ?? '';

      expect(body).toContain('Reviewed fix (Worked example) > Why does my catalog GetRecords request fail with NoApplicableCode?');
      expect(body).toContain('source id=\\"1\\" title=\\"Catalog\\"');
      expect(body).toContain('Reviewed fix (Worked example)');
      expect(body).not.toContain('Synthetic Reviewer');
    });

    it('should cite the section of the linked page for an example linked to a heading', async function () {
      const answer = await ask('My points request to the elevation service answers HTTP 400 although the positions look correct');

      expect(answer.sources.map((source) => source.url)).toContain(`${PORTAL}${ELEVATION}#request`);
      expect(answer.sources.every((source) => source.url.startsWith(PORTAL))).toBe(true);
    });
  });

  describe('re-ingestion', function () {
    beforeEach(async function () {
      await engine();
    });

    it('should skip while neither the corpus version nor the examples file changed, also after a restart', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();
      const embedded = embedder.embedCalls;

      const again = await service.ingest();
      const restarted = await (
        await (async (): Promise<DependencyContainer> =>
          (
            await buildEngine({
              pool: schema.pool,
              fetcher: corpus,
              embedder: new HashingEmbedder(),
              chatModel: llm.chatModel(),
              workedExamples: examples,
            })
          ).container)()
      )
        .resolve(CorpusIngestionService)
        .ingest();

      expect(again).toEqual({ status: 'unchanged', corpusVersion: 'fixture-v1' });
      expect(restarted).toEqual({ status: 'unchanged', corpusVersion: 'fixture-v1' });
      expect(embedder.embedCalls).toBe(embedded);
    });

    it('should re-ingest when the content hash of the examples file changes, atomically, without embedding the corpus again', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();
      const embeddedBefore = embedder.embedCalls;
      const oldChunkIds = (await schema.pool.query<{ id: string }>('SELECT id FROM corpus_chunks')).rows.map((row) => row.id);
      examples.text = jsonl(
        example({ id: 'new-1' }),
        example({
          id: 'new-2',
          question: 'Why is the carto cafe symbol brown?',
          linkedPage: '/docs/MapColonies/openstreetmap/osm-carto/osm-carto-symbols#amenities',
          verifiedFix: 'Amenities are brown by design.',
        })
      );

      const result = await service.ingest();

      expect(result).toMatchObject({ status: 'ingested', corpusVersion: 'fixture-v1', chunks: CORPUS_CHUNKS + 2 });
      // only the two new examples were embedded: the six corpus chunks were copied with their vectors
      expect(embedder.embedCalls - embeddedBefore).toBe(2);
      await expect(chunkKinds()).resolves.toEqual({ openapi: 2, page: CORPUS_CHUNKS - 2, worked_example: 2 });
      await expect(exampleChunkQuestions()).resolves.toEqual([
        'Reviewed fix (Worked example) > Why does the elevation points request return zero heights for my positions?',
        'Reviewed fix (Worked example) > Why is the carto cafe symbol brown?',
      ]);

      const { rows: ingestions } = await schema.pool.query<{ status: string }>('SELECT status FROM corpus_ingestions');

      expect(ingestions).toEqual([{ status: 'active' }]);

      const { rows: stale } = await schema.pool.query('SELECT 1 FROM corpus_chunks WHERE id = ANY($1::bigint[])', [oldChunkIds]);

      expect(stale).toHaveLength(0);

      // the corpus chunks that were copied still search the same
      const active = (await container.resolve(CorpusRepository).getActive())!;
      const retrieval = await container.resolve(HybridRetriever).retrieve(active.id, 'valhalla isochrones amenity cafes brown');

      expect(retrieval.chunks[0]?.chunk.path).toContain('osm-carto');
    });

    it('should re-ingest on a change that only alters the bytes of the file, because the hash is of its content', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();

      examples.text = `${examples.text}\n`;

      await expect(service.ingest()).resolves.toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS + EXAMPLE_CHUNKS });
    });

    it('should drop the examples when the file no longer has them, and keep them out of searches', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();

      examples.text = jsonl();
      const result = await service.ingest();

      expect(result).toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS });
      await expect(chunkKinds()).resolves.not.toHaveProperty('worked_example');
    });

    it('should re-ingest the examples with the corpus when the corpus version changes, and validate their pages against it', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();
      const next = loadFixtureCorpus();
      next.version = 'fixture-v2';
      next.pages = next.pages.filter((page) => page.path !== CATALOG);
      corpus.corpus = next;

      const result = await service.ingest();

      expect(result).toMatchObject({ status: 'ingested', corpusVersion: 'fixture-v2' });
      expect(result.status === 'ingested' && result.workedExamples?.accepted).toEqual(['synthetic-dem-positions']);
      expect(
        result.status === 'ingested' && result.workedExamples?.rejected.find((rejection) => rejection.id === 'synthetic-catalog-bbox')
      ).toMatchObject({
        reason: 'unknown_page',
      });
      await expect(chunkKinds()).resolves.toMatchObject({ worked_example: 1 });

      const { rows } = await schema.pool.query('SELECT status, corpus_version AS "version" FROM corpus_ingestions');

      expect(rows).toEqual([{ status: 'active', version: 'fixture-v2' }]);
    });

    it('should keep the active ingestion, and not ingest, when the examples file cannot be read later', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();
      examples.failure = new Error('HTTP 500');
      corpus.corpus = { ...loadFixtureCorpus(), version: 'fixture-v2' };

      const result = await service.ingest();

      expect(result).toMatchObject({ status: 'failed' });
      await expect(container.resolve(CorpusRepository).getActive()).resolves.toMatchObject({
        corpusVersion: 'fixture-v1',
        chunkCount: CORPUS_CHUNKS + EXAMPLE_CHUNKS,
      });
    });

    it('should fail on a file of an unsupported schemaVersion, loudly, keeping what is active', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();
      examples.text = '{"format":"azimuth-worked-examples","schemaVersion":2}';

      const result = await service.ingest();

      expect(result.status).toBe('failed');
      expect(logs.text()).toContain('unsupported Worked examples schemaVersion 2');
      await expect(chunkKinds()).resolves.toMatchObject({ worked_example: EXAMPLE_CHUNKS });
    });

    it('should ingest the corpus without examples when they cannot be read and there is nothing active yet, and add them on the next run', async function () {
      const service = container.resolve(CorpusIngestionService);
      examples.failure = new Error('HTTP 500');

      const first = await service.ingest();
      examples.failure = undefined;
      const second = await service.ingest();

      expect(first).toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS });
      expect(second).toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS + EXAMPLE_CHUNKS });
    });

    it('should hand the Corpus over to the active holder after an examples-only re-ingestion', async function () {
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();
      examples.text = jsonl(example());

      await service.ingest();

      expect(container.resolve(ActiveCorpus).of('fixture-v1')?.corpus.version).toBe('fixture-v1');
    });
  });

  describe('with a Seed set', function () {
    const seed = (): InMemorySeedSetSource =>
      new InMemorySeedSetSource({
        s1: 'Why does the elevation points request return zero heights for my positions?',
        s2: 'Which style draws cafes in brown',
      });

    it('should reject an example that overlaps the Seed set and ingest the others', async function () {
      await engine({
        seedSet: seed(),
        examplesText: jsonl(
          example(),
          example({ id: 'ex-2', question: 'Why does the catalog answer with an empty record list for my layer?', linkedPage: CATALOG })
        ),
      });

      const result = await container.resolve(CorpusIngestionService).ingest();

      expect(result.status === 'ingested' && result.workedExamples?.accepted).toEqual(['ex-2']);
      expect(result.status === 'ingested' && result.workedExamples?.rejected).toEqual([
        expect.objectContaining({ id: 'ex-1', reason: 'seed_set_overlap', detail: expect.stringContaining('Seed set item s1') as string }),
      ]);
      await expect(exampleChunkQuestions()).resolves.toEqual([
        'Reviewed fix (Worked example) > Why does the catalog answer with an empty record list for my layer?',
      ]);

      // the Seed set itself is never stored
      const { rows } = await schema.pool.query(`SELECT 1 FROM corpus_chunks WHERE content ILIKE '%which style draws cafes in brown%'`);

      expect(rows).toHaveLength(0);
      await expect(container.resolve(CorpusRepository).getActive()).resolves.toMatchObject({
        seedSetHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      });
    });

    it('should re-check the examples when the Seed set changes, even though the examples file did not', async function () {
      const seedSet = new InMemorySeedSetSource({ s2: 'Which style draws cafes in brown' });
      await engine({ seedSet, examplesText: jsonl(example()) });
      const service = container.resolve(CorpusIngestionService);
      await service.ingest();

      await expect(chunkKinds()).resolves.toMatchObject({ worked_example: 1 });

      seedSet.questions = { ...seedSet.questions, s3: 'Why does the elevation points request return zero heights for my positions' };
      const result = await service.ingest();

      expect(result).toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS });
      await expect(chunkKinds()).resolves.not.toHaveProperty('worked_example');
    });

    it('should not ingest examples it cannot check against a configured Seed set that cannot be read', async function () {
      const broken = new InMemorySeedSetSource({});
      broken.load = async (): Promise<never> => Promise.reject(new Error('the Seed set is invalid'));
      await engine({ seedSet: broken });

      const result = await container.resolve(CorpusIngestionService).ingest();

      // nothing is active yet, so the corpus alone is ingested: no example got in without the check
      expect(result).toMatchObject({ status: 'ingested', chunks: CORPUS_CHUNKS });
      await expect(chunkKinds()).resolves.not.toHaveProperty('worked_example');
    });
  });
});
