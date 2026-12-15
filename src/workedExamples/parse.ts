import { normalizePagePath } from '@src/eval/seedSet';
import { WORKED_EXAMPLES_FORMAT, WORKED_EXAMPLES_SCHEMA_VERSION, type Rejection, type WorkedExample } from './types';

/** Thrown for a file that cannot be read as a Worked examples file at all (not for one bad example: that one is rejected). */
class WorkedExamplesFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'WorkedExamplesFormatError';
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_QUESTION_CHARS = 2000;
const MAX_FIX_CHARS = 8000;
const MAX_TAGS = 10;
const MAX_TAG_CHARS = 40;
const FIELDS: ReadonlySet<string> = new Set(['id', 'question', 'verifiedFix', 'linkedPage', 'reviewed', 'reviewer', 'reviewedAt', 'tags']);
const NO_FRAGMENT = -1;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ][\d:.]+(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

/** An example as the file states it: format checked, nothing else (the page, credentials and Seed set checks come later). */
interface ParsedExample extends WorkedExample {
  /** The path of `linkedPage` without portal baseUrl and fragment. */
  linkedPath: string;
  linkedAnchor?: string;
  line: number;
}

interface ParsedFile {
  examples: ParsedExample[];
  /** Entries that failed the format check (and duplicates), by id or line. */
  rejected: Rejection[];
}

interface ParseOptions {
  /** `services.portal.url`: its path (the baseUrl) is stripped from a linked page given as a full URL. */
  portalUrl?: string;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The page path and the anchor of a `linkedPage` value (a path, with or without `#anchor`, or a full portal URL). */
function splitLinkedPage(value: string, portalUrl?: string): { path: string; anchor?: string } {
  const hash = value.indexOf('#');
  let anchor = hash === NO_FRAGMENT ? '' : value.slice(hash + 1).trim();
  try {
    anchor = decodeURIComponent(anchor);
  } catch {
    // not percent-encoded after all: use it as written
  }
  return { path: normalizePagePath(hash === NO_FRAGMENT ? value : value.slice(0, hash), portalUrl), ...(anchor !== '' ? { anchor } : {}) };
}

/** Checks one entry. Returns the problems found (field names only, never values) or the parsed example. */
function validateEntry(raw: Record<string, unknown>, line: number, options: ParseOptions): { problems: string[] } | { example: ParsedExample } {
  const problems: string[] = [];
  // counted, never named: a mangled line can have text as its keys, and the detail is logged
  const unknownFields = Object.keys(raw).filter((key) => !FIELDS.has(key)).length;
  if (unknownFields > 0) {
    problems.push(`${unknownFields} unknown field(s), the fields are ${[...FIELDS].join(', ')}`);
  }
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) {
    problems.push('"id" must be a string of letters, digits, ".", "_" or "-" (at most 64 characters)');
  }
  for (const [field, max] of [
    ['question', MAX_QUESTION_CHARS],
    ['verifiedFix', MAX_FIX_CHARS],
  ] as const) {
    const value = raw[field];
    if (!nonEmptyString(value)) {
      problems.push(`"${field}" must be a non-empty string`);
    } else if (value.length > max) {
      problems.push(`"${field}" is longer than ${max} characters`);
    }
  }
  if (!nonEmptyString(raw.linkedPage)) {
    problems.push('"linkedPage" must be a Corpus page path, optionally with #anchor');
  }
  if (typeof raw.reviewed !== 'boolean') {
    problems.push('"reviewed" must be true or false');
  }
  if (raw.reviewer !== undefined && !nonEmptyString(raw.reviewer)) {
    problems.push('"reviewer" must be a non-empty string when present');
  }
  if (
    raw.reviewedAt !== undefined &&
    !(typeof raw.reviewedAt === 'string' && ISO_DATE.test(raw.reviewedAt) && !Number.isNaN(Date.parse(raw.reviewedAt)))
  ) {
    problems.push('"reviewedAt" must be an ISO-8601 date or date-time when present');
  }
  if (raw.reviewed === true && (!nonEmptyString(raw.reviewer) || typeof raw.reviewedAt !== 'string')) {
    problems.push('a reviewed example needs "reviewer" and "reviewedAt"');
  }
  if (raw.tags !== undefined) {
    const tags = raw.tags;
    if (!Array.isArray(tags) || tags.length > MAX_TAGS || !tags.every((tag) => nonEmptyString(tag) && tag.length <= MAX_TAG_CHARS)) {
      problems.push(`"tags" must be an array of at most ${MAX_TAGS} short, non-empty strings`);
    }
  }
  let linked: { path: string; anchor?: string } | undefined;
  if (nonEmptyString(raw.linkedPage)) {
    try {
      linked = splitLinkedPage(raw.linkedPage, options.portalUrl);
    } catch {
      problems.push('"linkedPage" is not a valid page path or URL');
    }
  }
  if (problems.length > 0 || linked === undefined) {
    return { problems };
  }

  return {
    example: {
      id: raw.id as string,
      question: (raw.question as string).trim(),
      verifiedFix: (raw.verifiedFix as string).trim(),
      linkedPage: raw.linkedPage as string,
      reviewed: raw.reviewed as boolean,
      ...(raw.reviewer !== undefined ? { reviewer: raw.reviewer as string } : {}),
      ...(raw.reviewedAt !== undefined ? { reviewedAt: raw.reviewedAt as string } : {}),
      ...(raw.tags !== undefined ? { tags: raw.tags as string[] } : {}),
      linkedPath: linked.path,
      ...(linked.anchor !== undefined ? { linkedAnchor: linked.anchor } : {}),
      line,
    },
  };
}

function checkHeader(header: unknown): void {
  if (!isRecord(header) || header.format !== WORKED_EXAMPLES_FORMAT) {
    throw new WorkedExamplesFormatError(
      `not a Worked examples file: it must start with {"format":"${WORKED_EXAMPLES_FORMAT}","schemaVersion":${WORKED_EXAMPLES_SCHEMA_VERSION}}`
    );
  }
  if (header.schemaVersion !== WORKED_EXAMPLES_SCHEMA_VERSION) {
    throw new WorkedExamplesFormatError(
      `unsupported Worked examples schemaVersion ${JSON.stringify(header.schemaVersion)}: this engine reads version ${WORKED_EXAMPLES_SCHEMA_VERSION}`
    );
  }
}

/** The entries of the file with their 1-based position: lines after the header (JSONL), or items of `examples` (JSON document). */
function readEntries(text: string): { entries: { position: number; value: unknown }[]; unreadable: Rejection[] } {
  const trimmed = text.trim();
  if (trimmed === '') {
    throw new WorkedExamplesFormatError('the Worked examples file is empty');
  }
  // one JSON document: {"format", "schemaVersion", "examples": [...]}; JSONL is the same header followed by one example per line
  const documentValue = tryParse(trimmed);
  if (documentValue.ok && isRecord(documentValue.value) && 'examples' in documentValue.value) {
    checkHeader(documentValue.value);
    const examples: unknown = documentValue.value.examples;
    if (!Array.isArray(examples)) {
      throw new WorkedExamplesFormatError('"examples" must be an array');
    }
    return { entries: (examples as unknown[]).map((value, index) => ({ position: index + 1, value })), unreadable: [] };
  }

  const entries: { position: number; value: unknown }[] = [];
  const unreadable: Rejection[] = [];
  let headerSeen = false;
  text.split(/\r?\n/).forEach((lineText, index) => {
    if (lineText.trim() === '') {
      return;
    }
    const parsed = tryParse(lineText);
    if (!headerSeen) {
      if (!parsed.ok) {
        throw new WorkedExamplesFormatError('not a Worked examples file: the first line is not JSON');
      }
      checkHeader(parsed.value);
      headerSeen = true;
      return;
    }
    if (parsed.ok) {
      entries.push({ position: index + 1, value: parsed.value });
    } else {
      unreadable.push({ line: index + 1, reason: 'invalid_format', detail: 'the line is not valid JSON' });
    }
  });
  return { entries, unreadable };
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Parses a Worked examples file (the format is documented in the README): JSONL with a header line
 * `{"format":"azimuth-worked-examples","schemaVersion":1}` followed by one example per line, or the same header and an `examples` array
 * in one JSON document. Every example is checked on its own, so one bad entry never takes the others down: it is returned in
 * `rejected` (by id, else by line) and the rest in `examples`. Nothing here quotes the text of an example.
 * @throws WorkedExamplesFormatError when the file as a whole is not a Worked examples file of a supported version
 */
function parseWorkedExamples(text: string, options: ParseOptions = {}): ParsedFile {
  const { entries, unreadable } = readEntries(text);
  const examples: ParsedExample[] = [];
  const rejected: Rejection[] = [...unreadable];
  const seen = new Set<string>();

  for (const { position, value } of entries) {
    if (!isRecord(value)) {
      rejected.push({ line: position, reason: 'invalid_format', detail: 'the entry is not a JSON object' });
      continue;
    }
    const id = typeof value.id === 'string' && ID_PATTERN.test(value.id) ? value.id : undefined;
    const result = validateEntry(value, position, options);
    if ('problems' in result) {
      rejected.push({ ...(id !== undefined ? { id } : {}), line: position, reason: 'invalid_format', detail: result.problems.join('; ') });
      continue;
    }
    if (seen.has(result.example.id)) {
      rejected.push({ id: result.example.id, line: position, reason: 'duplicate_id', detail: 'the id is used by an earlier example' });
      continue;
    }
    seen.add(result.example.id);
    examples.push(result.example);
  }
  return { examples, rejected };
}

export { parseWorkedExamples, splitLinkedPage, WorkedExamplesFormatError };
export type { ParsedExample, ParsedFile, ParseOptions };
