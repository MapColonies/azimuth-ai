import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assertOutsideGitRepos } from '@common/pathGuard';

/** The environment variable that names the Seed set file. There is deliberately no flag: the path stays out of shell history and scripts. */
const SEED_SET_ENV = 'AZIMUTH_SEED_SET';

type SeedKind = 'how_to' | 'failing_request';

/** One line of the Seed set JSONL (design §6). */
interface SeedItem {
  id: string;
  question: string;
  /** BCP 47-ish language code of the question, `en` or `he`. */
  language: string;
  kind: SeedKind;
  /** Corpus page paths (no baseUrl) that answer the question. Any of them counts as a hit. */
  expectedPages: string[];
  /** What a correct answer has to say, for the human grader. */
  answerPoints: string[];
  /** The English search form of a non-English or follow-up question, used for retrieval. */
  searchQueryEn?: string;
}

const KINDS: readonly string[] = ['how_to', 'failing_request'];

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
 * page copied from the browser (`https://host/developer-portal/docs/x/`) and the Corpus path (`/docs/x`) come out the same.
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

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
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
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      problems.push(`${where}: not valid JSON`);
      return;
    }
    if (!isRecord(raw)) {
      problems.push(`${where}: not a JSON object`);
      return;
    }

    const before = problems.length;
    for (const field of ['id', 'question', 'language'] as const) {
      if (!nonEmptyString(raw[field])) {
        problems.push(`${where}: "${field}" must be a non-empty string`);
      }
    }
    if (typeof raw.kind !== 'string' || !KINDS.includes(raw.kind)) {
      problems.push(`${where}: "kind" must be one of ${KINDS.join(', ')}`);
    }
    if (!isStringArray(raw.expectedPages) || raw.expectedPages.length === 0 || !raw.expectedPages.every(nonEmptyString)) {
      problems.push(`${where}: "expectedPages" must be a non-empty array of page paths`);
    }
    if (!isStringArray(raw.answerPoints)) {
      problems.push(`${where}: "answerPoints" must be an array of strings`);
    }
    if (raw.searchQueryEn !== undefined && !nonEmptyString(raw.searchQueryEn)) {
      problems.push(`${where}: "searchQueryEn" must be a non-empty string when present`);
    }
    if (typeof raw.id === 'string' && seen.has(raw.id)) {
      problems.push(`${where}: duplicate id`);
    }
    if (problems.length > before) {
      return;
    }

    seen.add(raw.id as string);
    items.push({
      id: raw.id as string,
      question: raw.question as string,
      language: raw.language as string,
      kind: raw.kind as SeedKind,
      expectedPages: (raw.expectedPages as string[]).map((page) => normalizePagePath(page, options.portalUrl)),
      answerPoints: raw.answerPoints as string[],
      ...(raw.searchQueryEn !== undefined ? { searchQueryEn: raw.searchQueryEn as string } : {}),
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

export { SEED_SET_ENV, SeedSetError, parseSeedSet, loadSeedSet, resolveSeedSetPath, normalizePagePath, searchTextOf, unknownExpectedPages };
export type { SeedItem, SeedKind, ParseSeedSetOptions };
