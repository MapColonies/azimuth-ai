/* eslint-disable @typescript-eslint/no-magic-numbers -- string scanning: character offsets and the -1 sentinel of indexOf */
import type { RequestBody } from './types';

const PLACEHOLDER_AT = /<[A-Za-z][A-Za-z0-9_ -]*>/y;
/** Bodies nested deeper than this are not parsed: real request bodies are shallow and recursion must stay bounded. */
const MAX_JSON_DEPTH = 100;
/** Brackets that open a candidate region are tried at most this often per message (balanced or not); this bounds the work on hostile input. */
const MAX_REGION_ATTEMPTS = 100;
const IDENTIFIER_START = /[A-Za-z_$]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$]/;

/** True for values that stand in for something the reader must fill: `<TOKEN>`, `<REDACTED>`, `{id}`. */
function isPlaceholder(value: string): boolean {
  return /^<[A-Za-z][A-Za-z0-9_ -]*>$/.test(value.trim()) || /^\{[A-Za-z][A-Za-z0-9_-]*\}$/.test(value.trim());
}

function startsPlaceholder(text: string, index: number): boolean {
  PLACEHOLDER_AT.lastIndex = index;
  return PLACEHOLDER_AT.test(text);
}

/**
 * Rewrites text that is almost JSON into JSON.
 * Strict mode only quotes bare `<PLACEHOLDER>` values (credentials arrive as an unquoted `<REDACTED>`).
 * Tolerant mode also removes comments and trailing commas, turns single-quoted strings into double-quoted ones and quotes bare keys.
 */
function rewriteJson(text: string, tolerant: boolean): string {
  let out = '';
  let index = 0;
  // the last significant (non-space) character written, to tell keys from values
  let previous = '';

  const write = (chunk: string): void => {
    out += chunk;
    const trimmed = chunk.trim();
    if (trimmed.length > 0) {
      previous = trimmed.slice(-1);
    }
  };

  while (index < text.length) {
    const char = text.charAt(index);

    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text.charAt(end) !== '"') {
        end += text.charAt(end) === '\\' ? 2 : 1;
      }
      write(text.slice(index, end + 1));
      index = end + 1;
    } else if (tolerant && char === "'") {
      let end = index + 1;
      let content = '';
      while (end < text.length && text.charAt(end) !== "'") {
        if (text.charAt(end) === '\\' && end + 1 < text.length) {
          const escaped = text.charAt(end + 1);
          content += escaped === "'" ? "'" : `\\${escaped}`;
          end += 2;
        } else {
          content += text.charAt(end) === '"' ? '\\"' : text.charAt(end);
          end += 1;
        }
      }
      write(`"${content}"`);
      index = end + 1;
    } else if (tolerant && char === '/' && text.charAt(index + 1) === '/') {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
    } else if (tolerant && char === '/' && text.charAt(index + 1) === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
    } else if (char === '<' && startsPlaceholder(text, index)) {
      const end = text.indexOf('>', index);
      write(JSON.stringify(text.slice(index, end + 1)));
      index = end + 1;
    } else if (tolerant && char === ',') {
      let lookahead = index + 1;
      while (lookahead < text.length && /\s/.test(text.charAt(lookahead))) {
        lookahead += 1;
      }
      const next = text.charAt(lookahead);
      if (next === '}' || next === ']') {
        index += 1; // trailing comma
      } else {
        write(char);
        index += 1;
      }
    } else if (tolerant && IDENTIFIER_START.test(char)) {
      let end = index + 1;
      while (end < text.length && IDENTIFIER_PART.test(text.charAt(end))) {
        end += 1;
      }
      const word = text.slice(index, end);
      let afterWord = end;
      while (afterWord < text.length && /[ \t]/.test(text.charAt(afterWord))) {
        afterWord += 1;
      }
      if ((previous === '{' || previous === ',') && text.charAt(afterWord) === ':') {
        write(JSON.stringify(word));
      } else {
        write(word);
      }
      index = end;
    } else {
      write(char);
      index += 1;
    }
  }
  return out;
}

/** Parses JSON text. Returns the failure message instead of throwing. */
function tryParse(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'invalid JSON' };
  }
}

/** Deepest bracket nesting of the text, ignoring double-quoted strings. Computed without recursion. */
function nestingDepth(text: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (char === '\\') {
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      depth += 1;
      deepest = Math.max(deepest, depth);
    } else if (char === '}' || char === ']') {
      depth = Math.max(0, depth - 1);
    }
  }
  return deepest;
}

/**
 * Interprets text as a request body.
 * Valid JSON (bare `<REDACTED>` values allowed) lands in `json`; JSON that only parses after tolerant repairs also fills `repairedJson`
 * and keeps the original failure in `jsonError`, so the check can name the syntax problem and still look at the content.
 */
function parseBodyText(raw: string, contentType?: string): RequestBody {
  const body: RequestBody = { raw, ...(contentType !== undefined ? { contentType } : {}) };
  const trimmed = raw.trim();
  if (nestingDepth(trimmed) > MAX_JSON_DEPTH) {
    body.jsonError = `nested deeper than ${MAX_JSON_DEPTH} levels`;
    return body;
  }
  const strict = tryParse(rewriteJson(trimmed, false));
  if (strict.ok) {
    body.json = strict.value;
    return body;
  }
  body.jsonError = strict.error;
  const looksLikeJson = /^[{[]/.test(trimmed);
  if (looksLikeJson) {
    const tolerant = tryParse(rewriteJson(trimmed, true));
    if (tolerant.ok) {
      body.repairedJson = tolerant.value;
    }
  }
  return body;
}

interface JsonRegion {
  start: number;
  end: number;
  text: string;
}

function findClosing(text: string, start: number): number | undefined {
  const stack: string[] = [];
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (char === '\\') {
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']');
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== char) {
        return undefined;
      }
      if (stack.length === 0) {
        return index;
      }
    }
  }
  return undefined;
}

interface RegionSearch {
  /** Regions inside these ranges (for example a URL) are ignored. */
  skip?: { start: number; end: number }[];
  /** First index to look at; a search for the next region resumes at the end of the previous one. */
  from?: number;
  /** Shared across the searches of one message, so that repeated searches cannot multiply the work. */
  budget?: { attempts: number };
}

/**
 * Finds the first `{...}` or `[...]` region (brackets balanced, double-quoted strings respected) that looks like a JSON body.
 * One pass over the text from `from`; every candidate opening bracket costs one attempt of the budget.
 */
function findJsonRegion(text: string, search: RegionSearch = {}): JsonRegion | undefined {
  const { skip = [], from = 0 } = search;
  const budget = search.budget ?? { attempts: MAX_REGION_ATTEMPTS };
  for (let start = from; start < text.length && budget.attempts > 0; start += 1) {
    const char = text.charAt(start);
    if (char !== '{' && char !== '[') {
      continue;
    }
    if (skip.some((range) => start >= range.start && start < range.end)) {
      continue;
    }
    if (char === '[' && !/^\[\s*[{"]/.test(text.slice(start, start + 12))) {
      continue;
    }
    budget.attempts -= 1;
    const end = findClosing(text, start);
    if (end === undefined) {
      continue;
    }
    const region = text.slice(start, end + 1);
    if (/["':]/.test(region)) {
      return { start, end: end + 1, text: region };
    }
  }
  return undefined;
}

export { MAX_REGION_ATTEMPTS, isPlaceholder, rewriteJson, tryParse, parseBodyText, findJsonRegion, findClosing };
export type { JsonRegion, RegionSearch };
