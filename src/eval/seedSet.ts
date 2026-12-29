import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Ajv, type ErrorObject } from 'ajv';
import type { FromSchema } from 'json-schema-to-ts';
import { assertOutsideGitRepos } from '@common/pathGuard';

/** The environment variable that names the Seed set file. There is deliberately no flag: the path stays out of shell history and scripts. */
const SEED_SET_ENV = 'AZIMUTH_SEED_SET';

const KINDS = ['how_to', 'failing_request'] as const;

type SeedKind = (typeof KINDS)[number];

const EXPECTATIONS = ['answer', 'not_covered'] as const;

/** `not_covered`: the portal does not answer the question, and the engine should say so rather than answer. */
type SeedExpectation = (typeof EXPECTATIONS)[number];

/** One line of the Seed set JSONL (design §6). */
interface SeedItem {
  id: string;
  question: string;
  /** BCP 47-ish language code of the question, `en` or `he`. */
  language: string;
  kind: SeedKind;
  /** `answer` when the line leaves it out. */
  expected: SeedExpectation;
  /** Corpus page paths (no baseUrl) that answer the question. Any of them counts as a hit. Empty for a `not_covered` item. */
  expectedPages: string[];
  /** What a correct answer has to say, for the human grader. */
  answerPoints: string[];
  /** The English search form of a non-English or follow-up question, used for retrieval. */
  searchQueryEn?: string;
}

const nonEmptyString = { type: 'string', pattern: '\\S' } as const;

/** One line as written; unknown properties are ignored. */
const seedLineSchema = {
  type: 'object',
  required: ['id', 'question', 'language', 'kind', 'answerPoints'],
  properties: {
    id: nonEmptyString,
    question: nonEmptyString,
    language: nonEmptyString,
    kind: { enum: KINDS },
    expected: { enum: EXPECTATIONS },
    // whether it may be empty depends on `expected`, checked after the schema
    expectedPages: { type: 'array', items: nonEmptyString },
    answerPoints: { type: 'array', items: { type: 'string' } },
    searchQueryEn: nonEmptyString,
  },
} as const;

const validateLine = new Ajv({ allErrors: true }).compile<FromSchema<typeof seedLineSchema>>(seedLineSchema);

// one message per field in this order, whatever order Ajv reports the errors in
const FIELD_PROBLEMS: Readonly<Record<string, string>> = {
  id: '"id" must be a non-empty string',
  question: '"question" must be a non-empty string',
  language: '"language" must be a non-empty string',
  kind: `"kind" must be one of ${KINDS.join(', ')}`,
  expected: `"expected" must be one of ${EXPECTATIONS.join(', ')}`,
  expectedPages: '"expectedPages" must be a non-empty array of page paths',
  answerPoints: '"answerPoints" must be an array of strings',
  searchQueryEn: '"searchQueryEn" must be a non-empty string when present',
};

class SeedSetError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SeedSetError';
  }
}

interface ParseSeedSetOptions {
  /** `services.portal.url`: its path is stripped from the expected pages. */
  portalUrl?: string;
}

/** The path part of the portal URL (`services.portal.url`, e.g. `/developer-portal`), without trailing slash; empty for a root site. */
function baseUrlPathOf(portalUrl: string | undefined): string {
  if (portalUrl === undefined || portalUrl.trim() === '') {
    return '';
  }
  let value = portalUrl.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = new URL(value).pathname;
  }
  return value.replace(/\/+$/, '');
}

/**
 * A page path as the Corpus writes it: leading slash, no trailing slash, no origin, query, fragment or portal baseUrl. An expected
 * page copied from the browser with its origin (`host/developer-portal/docs/x/`) and the Corpus path (`/docs/x`) come out the same.
 * @param portalUrl the configured portal URL, whose path (the baseUrl) is stripped from the front
 */
function normalizePagePath(input: string, portalUrl?: string): string {
  let value = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = new URL(value).pathname;
  }
  value = value.replace(/[?#].*$/, '').replace(/\/+$/, '');
  value = value.startsWith('/') ? value : `/${value}`;
  const base = baseUrlPathOf(portalUrl);
  if (base !== '' && (value === base || value.startsWith(`${base}/`))) {
    value = value.slice(base.length) || '/';
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(line: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(line) as unknown };
  } catch {
    return undefined;
  }
}

function problemsOf(errors: readonly ErrorObject[]): string[] {
  const fields = new Set(
    errors.map((error) =>
      error.keyword === 'required' ? (error.params as { missingProperty: string }).missingProperty : (error.instancePath.split('/')[1] ?? '')
    )
  );
  if (fields.has('')) {
    return ['not a JSON object'];
  }
  return Object.entries(FIELD_PROBLEMS).flatMap(([field, problem]) => (fields.has(field) ? [problem] : []));
}

/** The check the schema cannot make: whether the expected pages may be empty depends on `expected`. Runs on invalid lines too. */
function expectedPagesProblem(expected: unknown, pages: unknown): string | undefined {
  const count = Array.isArray(pages) ? pages.length : 0;
  if (expected === 'not_covered') {
    return count > 0 ? '"expectedPages" must be empty when "expected" is not_covered' : undefined;
  }
  return count === 0 ? FIELD_PROBLEMS.expectedPages : undefined;
}

/**
 * Parses and validates the Seed set JSONL. Errors name the line and the field, never the content: the questions are private.
 * @throws SeedSetError with every problem found
 */
function parseSeedSet(text: string, options: ParseSeedSetOptions = {}): SeedItem[] {
  const problems: string[] = [];
  const items: SeedItem[] = [];
  const seen = new Set<string>();

  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '') {
      return;
    }
    const where = `line ${index + 1}`;
    const parsed = parseJson(line);
    if (parsed === undefined) {
      problems.push(`${where}: not valid JSON`);
      return;
    }
    const raw = parsed.value;
    const duplicate = isRecord(raw) && typeof raw.id === 'string' && seen.has(raw.id);
    const valid = validateLine(raw);
    const pagesProblem = isRecord(raw) ? expectedPagesProblem(raw.expected, raw.expectedPages) : undefined;
    if (!valid || pagesProblem !== undefined || duplicate) {
      const lineProblems = new Set([
        ...problemsOf(validateLine.errors ?? []),
        ...(pagesProblem !== undefined ? [pagesProblem] : []),
        ...(duplicate ? ['duplicate id'] : []),
      ]);
      problems.push(...[...lineProblems].map((problem) => `${where}: ${problem}`));
      return;
    }

    seen.add(raw.id);
    items.push({
      id: raw.id,
      question: raw.question,
      language: raw.language,
      kind: raw.kind,
      expected: raw.expected ?? 'answer',
      expectedPages: (raw.expectedPages ?? []).map((page) => normalizePagePath(page, options.portalUrl)),
      answerPoints: raw.answerPoints,
      ...(raw.searchQueryEn !== undefined ? { searchQueryEn: raw.searchQueryEn } : {}),
    });
  });

  if (problems.length > 0) {
    throw new SeedSetError(`the Seed set is invalid:\n  ${problems.join('\n  ')}`);
  }
  if (items.length === 0) {
    throw new SeedSetError('the Seed set has no items');
  }
  return items;
}

/** Reads a Seed set file. Does not apply the privacy guard: use `resolveSeedSetPath` for the real one. */
async function loadSeedSet(file: string, options: ParseSeedSetOptions = {}): Promise<SeedItem[]> {
  return parseSeedSet(await readFile(file, 'utf-8'), options);
}

/** The expected pages that are not in the ingested Corpus, by item id: a typo there silently lowers hit@5. */
function unknownExpectedPages(items: readonly SeedItem[], knownPaths: ReadonlySet<string>): { id: string; pages: string[] }[] {
  return items.flatMap((item) => {
    const pages = item.expectedPages.filter((page) => !knownPaths.has(page));
    return pages.length > 0 ? [{ id: item.id, pages }] : [];
  });
}

/** The Seed set path from `AZIMUTH_SEED_SET`, which must be set and outside every git work tree. */
function resolveSeedSetPath(env: NodeJS.ProcessEnv = process.env): string {
  const value = env[SEED_SET_ENV];
  if (value === undefined || value.trim() === '') {
    throw new SeedSetError(`set ${SEED_SET_ENV} to the path of the Seed set JSONL (outside the repositories); there is no other way to give it`);
  }
  const resolved = path.resolve(value);
  assertOutsideGitRepos(resolved, 'the Seed set');
  return resolved;
}

/** Whether the retrieval of an item is searched with the English form instead of the question itself. */
function searchTextOf(item: SeedItem): { query: string; via: 'question' | 'searchQueryEn' } | undefined {
  if (item.searchQueryEn !== undefined) {
    return { query: item.searchQueryEn, via: 'searchQueryEn' };
  }
  // the embedding model is English only: a non-English question without an English form cannot be measured
  return item.language.toLowerCase().startsWith('en') ? { query: item.question, via: 'question' } : undefined;
}

export { KINDS, SEED_SET_ENV, SeedSetError, parseSeedSet, loadSeedSet, resolveSeedSetPath, normalizePagePath, searchTextOf, unknownExpectedPages };
export type { SeedItem, SeedKind, SeedExpectation, ParseSeedSetOptions };
