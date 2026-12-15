/**
 * Worked examples (ADR-0003): a real support question with its verified fix, reviewed by a person, searched alongside
 * the Corpus and cited through the portal page it relates to (never through the chat it came from).
 */

/** The `schemaVersion` this engine reads; another version of the file is rejected loudly. */
export const WORKED_EXAMPLES_SCHEMA_VERSION = 1;

/** The `format` of the header line (JSONL) or document (JSON) that makes a file recognisable as a Worked examples file. */
export const WORKED_EXAMPLES_FORMAT = 'azimuth-worked-examples';

/** What the context line of a Worked example chunk starts with, before the example's question. */
export const WORKED_EXAMPLE_HEADER_PREFIX = 'Reviewed fix (Worked example) > ';

export interface WorkedExample {
  /** Stable, unique in the file; it is what logs and rejections name (`[A-Za-z0-9._-]`, at most 64 characters). Never derived from the question. */
  id: string;
  /** The support question, as an API consumer asked it, credentials removed. */
  question: string;
  /** The fix that was verified to solve it, Markdown. Credentials removed. */
  verifiedFix: string;
  /**
   * The portal page the example relates to and is cited through: a Corpus page (or API reference page) path, optionally followed by
   * `#anchor`, the id of one of its headings. A full portal URL is accepted and reduced to its path.
   */
  linkedPage: string;
  /** Only examples with `reviewed: true` are ingested. */
  reviewed: boolean;
  /** Who reviewed it (a person, required when `reviewed` is true). */
  reviewer?: string;
  /** When it was reviewed, ISO-8601 date or date-time (required when `reviewed` is true). */
  reviewedAt?: string;
  /** Free labels, e.g. `auth`, `wmts`. */
  tags?: string[];
}

/** Why an example was not ingested. The id and the reason are logged, never the text of the example. */
export type RejectionReason =
  'invalid_format' | 'duplicate_id' | 'not_reviewed' | 'credential' | 'internal_host' | 'unknown_page' | 'unknown_anchor' | 'seed_set_overlap';

export interface Rejection {
  /** The example's id; absent when the entry has none (then `line` says where it is). */
  id?: string;
  /** 1-based line (JSONL) or position (JSON document) of the entry. */
  line?: number;
  reason: RejectionReason;
  /** Short, never quoting the question or the fix: names the field, the kind of credential or the Seed set item. */
  detail: string;
}

/** The Worked examples file, fetched and hashed but not parsed yet. */
export interface WorkedExamplesFile {
  /** The location, for logs. */
  location: string;
  text: string;
  /** Hex sha256 of the file content; a change of it re-ingests. */
  hash: string;
}

/** One question of the Seed set as the overlap check sees it: the texts a Worked example must not resemble. */
export interface SeedSetEntry {
  id: string;
  texts: string[];
}

/** The Seed set (when `AZIMUTH_SEED_SET` names one), read only to keep Worked examples from overlapping it. */
export interface SeedSetData {
  /** Hex sha256 of the file content; a change of it re-checks the examples. */
  hash: string;
  entries: SeedSetEntry[];
}

/** What a worked_example chunk is cited at: the title, section and URL parts of the linked page. */
export interface LinkTarget {
  path: string;
  anchor?: string;
  title: string;
  section?: string;
}
