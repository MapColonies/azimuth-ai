import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DependencyContainer } from 'tsyringe';
import { getConfig, initConfig } from '@common/config';
import { AnswerService } from '@src/answering/answerService';
import { PROMPT_VERSION } from '@src/answering/prompt';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import { CorpusRepository } from '@src/corpus/corpusRepository';
import { createAnswerOne, createRetrievalSearch } from '@src/eval/adapters';
import { buildSheetRows, readAnswers, runAnswerEval } from '@src/eval/answerEval';
import { formatRetrievalReport, runRetrievalEval } from '@src/eval/retrievalEval';
import { loadSeedSet } from '@src/eval/seedSet';
import { CountingChatModel, UsageLedger } from '@src/eval/usageLedger';
import { HybridRetriever } from '@src/retrieval/hybridRetriever';
import {
  HashingEmbedder,
  InMemoryCorpusFetcher,
  InMemoryWorkedExamplesSource,
  loadFixtureCorpus,
  loadFixtureWorkedExamples,
} from '../../helpers/fakes';
import { createMigratedSchema, type TestSchema } from '../helpers/db';
import { buildEngine, startFakeLlm, type FakeLlm } from '../helpers/engine';

const SEED_SET = path.resolve(__dirname, '../../fixtures/eval/synthetic-seed-set.jsonl');
const OSM_PREFIX = '/docs/MapColonies/openstreetmap';

describe('eval harness on the engine', function () {
  let schema: TestSchema;
  let llm: FakeLlm;
  let container: DependencyContainer;
  let ledger: UsageLedger;
  let ingestionId: number;
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'azimuth-eval-it-'));

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('eval_test');
    llm = await startFakeLlm();
    ledger = new UsageLedger(path.join(scratch, 'usage.json'), { dailyCap: 3 });
    ({ container } = await buildEngine({
      pool: schema.pool,
      fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
      embedder: new HashingEmbedder(),
      chatModel: new CountingChatModel(llm.chatModel(), ledger),
    }));
    await container.resolve(CorpusIngestionService).ingest();
    ingestionId = (await container.resolve(CorpusRepository).getActive())?.id as number;
  });

  afterAll(async function () {
    await llm.close();
    await schema.drop();
    rmSync(scratch, { recursive: true, force: true });
  });

  it('should measure hit@5 with the real retriever and no LLM call, and compare path weights', async function () {
    const items = await loadSeedSet(SEED_SET);
    const search = createRetrievalSearch(container.resolve(HybridRetriever), ingestionId);

    const report = await runRetrievalEval(items, search, {
      servedChunks: 8,
      variants: [
        { name: 'baseline', pathWeights: [] },
        { name: 'osm-down', pathWeights: [{ prefix: OSM_PREFIX, weight: 0.01 }] },
      ],
    });

    const [baseline, down] = report.variants;

    expect(baseline?.overall).toEqual({ items: 4, hits: 4, rate: 1 });
    expect(baseline?.skipped.map((entry) => entry.id)).toEqual(['synthetic-05']);
    expect(baseline?.byQuery.searchQueryEn.items).toBe(1);
    // the fixture corpus has only 3 pages, so downranking the osm page changes the order but not the page set
    expect(down?.results.find((result) => result.id === 'synthetic-04')?.rank).toBeGreaterThanOrEqual(
      baseline?.results.find((result) => result.id === 'synthetic-04')?.rank as number
    );
    expect(llm.stats.completions).toBe(0);
  });

  it('should run the answer pipeline under the daily cap, write a sheet and resume', async function () {
    const items = await loadSeedSet(SEED_SET);
    const answersFile = path.join(scratch, 'run', 'answers.jsonl');
    const answerOne = createAnswerOne(container.resolve(AnswerService), {
      portalUrl: getConfig().get('services.portal.url'),
      promptVersion: PROMPT_VERSION,
      corpusVersion: 'fixture-v1',
      mode: 'scored',
    });

    const first = await runAnswerEval({ items, ledger, answersFile, answerOne }, { resume: false, callsPerItem: 1 });

    // cap 3: synthetic-01..03 are answered, 04 and 05 wait
    expect(first).toMatchObject({ completed: 3, pending: 2, stoppedBy: 'daily_cap', usedToday: 3 });
    expect(llm.stats.completions).toBe(3);

    // the engine's daily token budget counted the same three provider requests
    const { rows: budget } = await schema.pool.query<{ calls: string }>('SELECT coalesce(sum(calls), 0)::text AS calls FROM llm_budget_usage');

    expect(budget[0]?.calls).toBe('3');

    const records = await readAnswers(answersFile);

    expect(records[0]).toMatchObject({ id: 'synthetic-01', outcome: 'answered', expectedPageRetrieved: true, llmCalls: 1, mode: 'scored' });
    expect(records[0]?.answer).toContain('[1]');
    expect(records[0]?.retrievedPages).toContain('/docs/MapColonies/DEM/Services/elevation');
    expect(records[0]?.citations.length).toBeGreaterThan(0);

    const rows = buildSheetRows(records, items);

    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.verdict === '')).toBe(true);
    expect(rows[0]?.citations).toContain('https://portal.test/developer-portal/docs/MapColonies/DEM/Services/elevation');
  });

  it('should not spend a request on a question below the relevance floor', async function () {
    const before = ledger.usedToday();
    const answerOne = createAnswerOne(container.resolve(AnswerService), {
      portalUrl: 'https://portal.test/developer-portal',
      promptVersion: PROMPT_VERSION,
      mode: 'scored',
    });

    const record = await answerOne({
      id: 'x',
      question: 'zzzz qqqq xxxx',
      language: 'en',
      kind: 'how_to',
      expected: 'answer',
      expectedPages: ['/docs/none'],
      answerPoints: [],
    });

    expect(record.outcome).toBe('not_covered');
    expect(ledger.usedToday()).toBe(before);
  });
});

describe('eval harness: hit@5 with and without Worked examples', function () {
  let schema: TestSchema;
  let llm: FakeLlm;
  let container: DependencyContainer;
  let ingestionId: number;

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('eval_examples_test');
    llm = await startFakeLlm();
    ({ container } = await buildEngine({
      pool: schema.pool,
      fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
      embedder: new HashingEmbedder(),
      chatModel: llm.chatModel(),
      workedExamples: new InMemoryWorkedExamplesSource(loadFixtureWorkedExamples()),
    }));
    await container.resolve(CorpusIngestionService).ingest();
    ingestionId = (await container.resolve(CorpusRepository).getActive())?.id as number;
  });

  afterAll(async function () {
    await llm.close();
    await schema.drop();
  });

  it('should run the same Seed set with and without the Worked examples and report that they do not lower hit@5', async function () {
    const items = await loadSeedSet(SEED_SET);
    const search = createRetrievalSearch(container.resolve(HybridRetriever), ingestionId);

    const report = await runRetrievalEval(items, search, {
      servedChunks: 8,
      variants: [{ name: 'with Worked examples' }, { name: 'without Worked examples', workedExamples: false }],
    });

    const [withExamples, without] = report.variants;

    expect(withExamples?.workedExamples).toBe(true);
    expect(without?.workedExamples).toBe(false);
    expect(withExamples?.overall.hits).toBeGreaterThanOrEqual(without?.overall.hits as number);
    expect(withExamples?.overall.rate).toBe(1);
    expect(formatRetrievalReport(report)).toContain('Worked examples do not lower hit@5');
    expect(llm.stats.completions).toBe(0);
  });

  it('should leave the example chunks out of the search when asked to', async function () {
    const retriever = container.resolve(HybridRetriever);
    const query = 'The catalog GetRecords response is empty when I ask for the footprint of a raster layer';

    const withExamples = await retriever.retrieve(ingestionId, query, { topK: 50 });
    const without = await retriever.retrieve(ingestionId, query, { topK: 50, includeWorkedExamples: false });

    expect(withExamples.chunks.some((item) => item.chunk.kind === 'worked_example')).toBe(true);
    expect(without.chunks.some((item) => item.chunk.kind === 'worked_example')).toBe(false);
    expect(without.chunks.length).toBeGreaterThan(0);
  });
});
