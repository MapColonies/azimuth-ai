import { bodyProperties, type IndexedSpec, type PathEntry, type SpecIndex } from './specIndex';
import { editDistance, isObject, squash } from './schemaUtils';
import type { MatchResult } from './types';

const PARAM_SEGMENT = /\{([^{}]+)\}/g;

/** A literal segment may be off by one character per this many characters (at least one). */
const TYPO_CHARS_PER_EDIT = 4;
/** A near miss may be at most this many edits away in total. */
const MAX_TYPO_DISTANCE = 2;
/** A template is specific enough to call a typo of it when it has this many literal segments, or one this long. */
const MIN_LITERAL_SEGMENTS = 2;
const MIN_LITERAL_LENGTH = 7;
/** A bare body matches an operation when it shares at least this many keys with it (or all of its keys). */
const MIN_SHARED_KEYS = 2;

function splitSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches one request segment against one template segment, returning captured `{param}` values (or undefined when it does not match). */
function matchSegment(template: string, actual: string): Record<string, string> | undefined {
  if (!template.includes('{')) {
    return template.toLowerCase() === safeDecode(actual).toLowerCase() ? {} : undefined;
  }
  const names: string[] = [];
  let pattern = '';
  let last = 0;
  for (const match of template.matchAll(PARAM_SEGMENT)) {
    pattern += escapeRegex(template.slice(last, match.index));
    pattern += '(.+?)';
    names.push(match[1] ?? '');
    last = match.index + match[0].length;
  }
  pattern += escapeRegex(template.slice(last));
  const result = new RegExp(`^${pattern}$`, 'i').exec(actual);
  if (result === null) {
    return undefined;
  }
  return Object.fromEntries(names.map((name, position) => [name, safeDecode(result[position + 1] ?? '')]));
}

interface EntryMatch {
  entry: PathEntry;
  pathParams: Record<string, string>;
  /** Number of literal (non-parameter) segments: more means more specific. */
  literals: number;
  /** Segments of the request left over in front of the template (an unknown deployment prefix). */
  prefix: number;
}

/**
 * Matches the template against the tail of the request path, so an unknown deployment prefix (`/api/geocoding/v2/search/query`) does not matter.
 * Matching is case-insensitive, like the services' routers.
 */
function matchEntry(entry: PathEntry, requestSegments: string[]): EntryMatch | undefined {
  const count = entry.segments.length;
  if (count === 0 || requestSegments.length < count) {
    return undefined;
  }
  const tail = requestSegments.slice(requestSegments.length - count);
  const pathParams: Record<string, string> = {};
  let literals = 0;
  for (let position = 0; position < count; position += 1) {
    const captured = matchSegment(entry.segments[position] ?? '', tail[position] ?? '');
    if (captured === undefined) {
      return undefined;
    }
    Object.assign(pathParams, captured);
    if (!(entry.segments[position] ?? '').includes('{')) {
      literals += 1;
    }
  }
  return { entry, pathParams, literals, prefix: requestSegments.length - count };
}

function bestOf(matches: EntryMatch[]): EntryMatch | undefined {
  return [...matches].sort((a, b) => b.literals - a.literals || a.prefix - b.prefix)[0];
}

/* ---------- near misses ---------- */

interface NearMatch {
  spec: IndexedSpec;
  entry: PathEntry;
  distance: number;
  literals: number;
  pathParams: Record<string, string>;
}

function segmentLimit(length: number): number {
  return Math.max(1, Math.floor(length / TYPO_CHARS_PER_EDIT));
}

function nearEntry(spec: IndexedSpec, entry: PathEntry, requestSegments: string[]): NearMatch | undefined {
  const count = entry.segments.length;
  if (count === 0 || requestSegments.length < count) {
    return undefined;
  }
  const tail = requestSegments.slice(requestSegments.length - count);
  const pathParams: Record<string, string> = {};
  let distance = 0;
  let literals = 0;
  let literalLength = 0;
  for (let position = 0; position < count; position += 1) {
    const template = entry.segments[position] ?? '';
    const actual = tail[position] ?? '';
    const captured = matchSegment(template, actual);
    if (captured !== undefined) {
      Object.assign(pathParams, captured);
      literals += template.includes('{') ? 0 : 1;
      literalLength += template.includes('{') ? 0 : template.length;
      continue;
    }
    if (template.includes('{')) {
      return undefined;
    }
    const limit = segmentLimit(template.length);
    const apart = editDistance(squash(template), squash(safeDecode(actual)), limit);
    if (apart > limit) {
      return undefined;
    }
    distance += Math.max(apart, 1);
    literals += 1;
    literalLength += template.length;
  }
  // a lone short segment such as `/layers` or `/points` is too generic to call a typo: other services have such paths too
  const strongEnough = literals >= MIN_LITERAL_SEGMENTS || literalLength >= MIN_LITERAL_LENGTH;
  if (distance === 0 || distance > MAX_TYPO_DISTANCE || !strongEnough) {
    return undefined;
  }
  return { spec, entry, distance, literals, pathParams };
}

function findNearMatch(index: SpecIndex, requestSegments: string[]): NearMatch | undefined {
  const near: NearMatch[] = [];
  for (const spec of index.specs) {
    for (const entry of spec.entries) {
      const found = nearEntry(spec, entry, requestSegments);
      if (found !== undefined) {
        near.push(found);
      }
    }
  }
  if (near.length === 0) {
    return undefined;
  }
  const lowest = Math.min(...near.map((item) => item.distance));
  const closest = near.filter((item) => item.distance === lowest);
  const specs = new Set(closest.map((item) => item.spec.id));
  if (specs.size > 1) {
    return undefined;
  }
  const templates = new Set(closest.map((item) => item.entry.template));
  if (templates.size > 1) {
    return undefined;
  }
  return closest[0];
}

/* ---------- public ---------- */

/**
 * Finds the one spec that documents the request path.
 *
 * - The path is matched against the tail of every path template of every spec (so unknown deployment prefixes and hosts do not matter);
 *   server base paths from `servers` are tried as well. Inside one spec the most specific template wins (`/replica/latest` over `/replica/{replicaId}`).
 * - `matched`: exactly one spec has a matching template. Only then is the request checked.
 * - `ambiguous`: several specs match; `none`: no spec matches. Nothing is checked in either case.
 * - `near_match`: no template matches, but exactly one is one or two typos away (`/export-task/5`). The caller checks against it and reports `unknown_path`.
 */
function matchSpec(path: string | undefined, index: SpecIndex): MatchResult {
  if (path === undefined) {
    return { status: 'none', reason: 'no_path' };
  }
  const requestSegments = splitSegments(path);
  const bySpec = new Map<string, EntryMatch>();
  for (const spec of index.specs) {
    const matches = spec.entries.map((entry) => matchEntry(entry, requestSegments)).filter((match): match is EntryMatch => match !== undefined);
    const best = bestOf(matches);
    if (best !== undefined) {
      bySpec.set(spec.id, best);
    }
  }

  if (bySpec.size > 1) {
    return { status: 'ambiguous', specIds: [...bySpec.keys()] };
  }
  const only = [...bySpec.entries()][0];
  if (only !== undefined) {
    const [specId, match] = only;
    return {
      status: 'matched',
      via: 'path',
      specId,
      template: match.entry.template,
      pathParams: match.pathParams,
      allowedMethods: [...match.entry.operations.keys()],
    };
  }

  const near = findNearMatch(index, requestSegments);
  if (near !== undefined) {
    return {
      status: 'near_match',
      specId: near.spec.id,
      template: near.entry.template,
      pathParams: near.pathParams,
      allowedMethods: [...near.entry.operations.keys()],
    };
  }
  return { status: 'none', reason: 'no_matching_path' };
}

/**
 * Decides what to do with a bare JSON body that comes without a path.
 *
 * The body is recognised by its top-level property names: every operation with a JSON request body is scored by how many of the body's keys it knows.
 * A body matches an operation when at least one key is known and either all keys are known or at least two are. The check runs only when exactly one
 * operation scores highest; with a tie, or no overlap (for example when the key names are all wrong), nothing is checked.
 */
function matchBodySignature(body: unknown, index: SpecIndex): MatchResult {
  if (!isObject(body)) {
    return { status: 'none', reason: 'body_not_recognised' };
  }
  const keys = Object.keys(body);
  const scored: { spec: IndexedSpec; entry: PathEntry; method: string; score: number }[] = [];
  for (const spec of index.specs) {
    for (const entry of spec.entries) {
      for (const operation of entry.operations.values()) {
        const known = new Set(bodyProperties(spec, operation));
        const score = keys.filter((key) => known.has(key)).length;
        if (score > 0 && (score === keys.length || score >= MIN_SHARED_KEYS)) {
          scored.push({ spec, entry, method: operation.method, score });
        }
      }
    }
  }
  if (scored.length === 0) {
    return { status: 'none', reason: 'body_not_recognised' };
  }
  const top = Math.max(...scored.map((item) => item.score));
  const best = scored.filter((item) => item.score === top);
  const unique = new Set(best.map((item) => `${item.spec.id} ${item.entry.template} ${item.method}`));
  if (unique.size > 1) {
    return { status: 'ambiguous', specIds: [...new Set(best.map((item) => item.spec.id))] };
  }
  const winner = best[0];
  if (winner === undefined) {
    return { status: 'none', reason: 'body_not_recognised' };
  }
  return {
    status: 'matched',
    via: 'body_signature',
    specId: winner.spec.id,
    template: winner.entry.template,
    pathParams: {},
    allowedMethods: [...winner.entry.operations.keys()],
    method: winner.method,
  };
}

export { matchSpec, matchBodySignature, splitSegments };
