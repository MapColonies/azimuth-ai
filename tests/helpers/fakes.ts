import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { TokenCounter } from '@src/corpus/chunking/textSplitter';
import type { CorpusFetcher } from '@src/corpus/corpusFetcher';
import type { AzimuthCorpus } from '@src/corpus/types';
import type { Embedder } from '@src/embeddings/embedder';
import { sha256, type SeedSetSource, type WorkedExamplesSource } from '@src/workedExamples/sources';
import type { SeedSetData, WorkedExamplesFile } from '@src/workedExamples/types';

const FIXTURE_CORPUS_PATH = path.resolve(__dirname, '../fixtures/corpus.json');

/** A fresh copy of the fixture corpus (tests may mutate it). */
function loadFixtureCorpus(): AzimuthCorpus {
  return JSON.parse(readFileSync(FIXTURE_CORPUS_PATH, 'utf-8')) as AzimuthCorpus;
}

/** Counts whitespace separated words: a deterministic stand-in for the model tokenizer. */
const wordCounter: TokenCounter = { count: (text) => (text.match(/\S+/g) ?? []).length };

const WORD_PATTERN = /[\p{L}\p{N}_]+/gu;
// wide enough that unrelated words rarely share a bucket
const HASHING_DIMENSIONS = 2048;

/**
 * A deterministic embedder without a model: a normalized bag of hashed words. Texts sharing words are similar, unrelated texts have a
 * cosine similarity close to 0, so relevance-floor behaviour can be tested.
 */
class HashingEmbedder implements Embedder {
  public embedCalls = 0;

  public constructor(
    public readonly modelId = 'test/hashing-embedder',
    public readonly dimensions = HASHING_DIMENSIONS
  ) {}

  public async getTokenCounter(): Promise<TokenCounter> {
    return Promise.resolve(wordCounter);
  }

  public async embedPassages(texts: string[]): Promise<number[][]> {
    this.embedCalls += texts.length;
    return Promise.resolve(texts.map((text) => this.vector(text)));
  }

  public async embedQuery(text: string): Promise<number[]> {
    return Promise.resolve(this.vector(text));
  }

  private vector(text: string): number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    for (const word of text.toLowerCase().match(WORD_PATTERN) ?? []) {
      const bucket = createHash('md5').update(word).digest().readUInt32BE(0) % this.dimensions;
      vector[bucket] = (vector[bucket] ?? 0) + 1;
    }
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
    return vector.map((value) => value / norm);
  }
}

/** A corpus fetcher over an in-memory corpus that tests can replace between ingestions. */
class InMemoryCorpusFetcher implements CorpusFetcher {
  public readonly location = 'memory://fixture';

  public constructor(public corpus: AzimuthCorpus) {}

  public async fetch(): Promise<AzimuthCorpus> {
    return Promise.resolve(structuredClone(this.corpus));
  }
}

const FIXTURE_WORKED_EXAMPLES_PATH = path.resolve(__dirname, '../fixtures/worked-examples/synthetic-worked-examples.jsonl');

/** The synthetic Worked examples file (see tests/fixtures/worked-examples). */
function loadFixtureWorkedExamples(): string {
  return readFileSync(FIXTURE_WORKED_EXAMPLES_PATH, 'utf-8');
}

/** A Worked examples source over text in memory that tests can replace between ingestions; `failure` makes the next fetches throw. */
class InMemoryWorkedExamplesSource implements WorkedExamplesSource {
  public readonly location = 'memory://worked-examples';
  public failure?: Error;

  public constructor(public text: string) {}

  public async fetch(): Promise<WorkedExamplesFile> {
    if (this.failure !== undefined) {
      return Promise.reject(this.failure);
    }
    return Promise.resolve({ location: this.location, text: this.text, hash: sha256(this.text) });
  }
}

/** A Seed set in memory: `questions` are the Seed set questions by item id. */
class InMemorySeedSetSource implements SeedSetSource {
  public constructor(public questions: Record<string, string>) {}

  public async load(): Promise<SeedSetData> {
    const entries = Object.entries(this.questions).map(([id, question]) => ({ id, texts: [question] }));
    return Promise.resolve({ hash: sha256(JSON.stringify(entries)), entries });
  }
}

const REQUEST_CHECK_SLICE_DIR = path.resolve(__dirname, '../unit/requestCheck/fixtures');

/**
 * A Corpus of the five real OpenAPI specs and of the OGC, host and authentication pages of the real docs (the cut-down slices of the
 * request check tests), for end-to-end tests of pasted requests. Unlike `loadFixtureCorpus` it has the specs those tests check against.
 */
function loadRequestCheckCorpus(): AzimuthCorpus {
  const specs = JSON.parse(readFileSync(path.join(REQUEST_CHECK_SLICE_DIR, 'corpus-slice.json'), 'utf-8')) as {
    openapi: (Omit<AzimuthCorpus['openapi'][number], 'specFile'> & { specFile?: string })[];
    pages: (Omit<AzimuthCorpus['pages'][number], 'title'> & { title?: string })[];
  };
  const rules = JSON.parse(readFileSync(path.join(REQUEST_CHECK_SLICE_DIR, 'rules-corpus-slice.json'), 'utf-8')) as { pages: typeof specs.pages };
  const own = new Set(rules.pages.map((page) => page.path));
  return {
    schemaVersion: 1,
    version: 'request-check-fixture-v1',
    generatedAt: '2026-10-29T00:00:00.000Z',
    // the slices keep only what the request check reads: a page may lack its title
    pages: [...rules.pages, ...specs.pages.filter((page) => !own.has(page.path))]
      .map((page) => ({ ...page, title: page.title ?? page.path.split('/').pop() ?? page.path }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    openapi: specs.openapi.map((spec) => ({ ...spec, specFile: spec.specFile ?? `/openapi/${spec.id}.yaml` })),
  };
}

export {
  FIXTURE_WORKED_EXAMPLES_PATH,
  loadFixtureWorkedExamples,
  InMemoryWorkedExamplesSource,
  InMemorySeedSetSource,
  FIXTURE_CORPUS_PATH,
  loadFixtureCorpus,
  loadRequestCheckCorpus,
  wordCounter,
  HashingEmbedder,
  InMemoryCorpusFetcher,
};
