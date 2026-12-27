/** Helpers for reading OpenAPI documents. Everything here is local-`$ref` only (the five specs have no remote refs). */

type Json = Record<string, unknown>;

const LOCAL_REF_PREFIX = '#/';
const MAX_REF_DEPTH = 20;
const MAX_TYPE_DEPTH = 10;
const DEFAULT_EDIT_CAP = 4;
/** A transposition looks two letters back. */
const TRANSPOSITION_SPAN = 2;
/** A name may be off by one character per this many characters (at least one). */
const NAME_CHARS_PER_EDIT = 4;
const MIN_PREFIX_MATCH_LENGTH = 3;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Json | undefined {
  return isObject(value) ? value : undefined;
}

/** Follows a local JSON pointer such as `#/components/schemas/error`. */
function resolvePointer(doc: Json, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  let current: unknown = doc;
  for (const rawPart of ref.slice(LOCAL_REF_PREFIX.length).split('/')) {
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObject(current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

/** Resolves `$ref` chains (with a loop guard). Returns the value itself when it is not a reference. */
function deref(doc: Json, value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < MAX_REF_DEPTH; depth += 1) {
    if (!isObject(current) || typeof current.$ref !== 'string') {
      return current;
    }
    current = resolvePointer(doc, current.$ref);
  }
  return current;
}

/** The `default` of a schema (following `$ref` and `allOf`, where a spec often puts the enum and the default on different levels). */
function schemaDefault(doc: Json, schema: unknown, depth = 0): unknown {
  const resolved = deref(doc, schema);
  if (!isObject(resolved) || depth > MAX_TYPE_DEPTH) {
    return undefined;
  }
  if (resolved.default !== undefined) {
    return resolved.default;
  }
  for (const branch of Array.isArray(resolved.allOf) ? resolved.allOf : []) {
    const found = schemaDefault(doc, branch, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/** Merges `allOf` branches (and `$ref`s) of an object schema into one `properties`/`required` view. */
function collectObjectShape(
  doc: Json,
  schema: unknown,
  seen = new Set<unknown>()
): { properties: Record<string, unknown>; required: string[]; closed: boolean } {
  const result = { properties: {} as Record<string, unknown>, required: [] as string[], closed: false };
  const resolved = deref(doc, schema);
  if (!isObject(resolved) || seen.has(resolved)) {
    return result;
  }
  seen.add(resolved);

  if (isObject(resolved.properties)) {
    Object.assign(result.properties, resolved.properties);
  }
  if (Array.isArray(resolved.required)) {
    result.required.push(...resolved.required.filter((name): name is string => typeof name === 'string'));
  }
  result.closed = resolved.additionalProperties === false;
  if (Array.isArray(resolved.allOf)) {
    for (const branch of resolved.allOf) {
      const nested = collectObjectShape(doc, branch, seen);
      Object.assign(result.properties, nested.properties);
      result.required.push(...nested.required);
      result.closed = result.closed || nested.closed;
    }
  }
  return result;
}

/** The JSON types a schema can take (follows `$ref`, `allOf`, `anyOf`, `oneOf`, `nullable` and infers from `enum`). */
function effectiveTypes(doc: Json, schema: unknown, depth = 0): Set<string> {
  const types = new Set<string>();
  const resolved = deref(doc, schema);
  if (!isObject(resolved) || depth > MAX_TYPE_DEPTH) {
    return types;
  }
  if (typeof resolved.type === 'string') {
    types.add(resolved.type);
  } else if (Array.isArray(resolved.type)) {
    resolved.type.forEach((type) => typeof type === 'string' && types.add(type));
  }
  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    const branches = resolved[key];
    if (Array.isArray(branches)) {
      branches.forEach((branch) => effectiveTypes(doc, branch, depth + 1).forEach((type) => types.add(type)));
    }
  }
  if (types.size === 0 && Array.isArray(resolved.enum)) {
    resolved.enum.forEach((value) => types.add(value === null ? 'null' : typeof value));
  }
  if (types.size === 0 && isObject(resolved.properties)) {
    types.add('object');
  }
  return types;
}

/** Edit distance where swapping two neighbouring letters (`qeury`) is one edit; capped for speed (returns `cap + 1` when the strings are farther apart). */
function editDistance(a: string, b: string, cap = DEFAULT_EDIT_CAP): number {
  if (Math.abs(a.length - b.length) > cap) {
    return cap + 1;
  }
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= b.length; column += 1) {
      const cost = a.charAt(row - 1) === b.charAt(column - 1) ? 0 : 1;
      let distance = Math.min((previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1, (previous[column - 1] ?? 0) + cost);
      if (
        row >= TRANSPOSITION_SPAN &&
        column >= TRANSPOSITION_SPAN &&
        a.charAt(row - 1) === b.charAt(column - TRANSPOSITION_SPAN) &&
        a.charAt(row - TRANSPOSITION_SPAN) === b.charAt(column - 1)
      ) {
        distance = Math.min(distance, (beforePrevious[column - TRANSPOSITION_SPAN] ?? 0) + 1);
      }
      current[column] = distance;
    }
    beforePrevious = previous;
    previous = current;
  }
  return Math.min(previous[b.length] ?? cap + 1, cap + 1);
}

/** Lower-cases and drops separators so `geoContext`, `geo-context` and `geo_context` compare equal. */
function squash(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The candidate that is most likely a typo of `name`, if any is close enough. */
function closestName(name: string, candidates: string[]): string | undefined {
  const target = squash(name);
  let best: { candidate: string; distance: number } | undefined;
  for (const candidate of candidates) {
    const squashed = squash(candidate);
    const limit = Math.max(1, Math.floor(Math.min(target.length, squashed.length) / NAME_CHARS_PER_EDIT));
    const distance = target === squashed ? 0 : editDistance(target, squashed, limit);
    const closeEnough =
      distance <= limit ||
      (target.length >= MIN_PREFIX_MATCH_LENGTH &&
        squashed.length >= MIN_PREFIX_MATCH_LENGTH &&
        (squashed.startsWith(target) || target.startsWith(squashed)));
    if (closeEnough && (best === undefined || distance < best.distance)) {
      best = { candidate, distance };
    }
  }
  return best?.candidate;
}

function toUpperSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

export {
  isObject,
  asObject,
  resolvePointer,
  deref,
  schemaDefault,
  collectObjectShape,
  effectiveTypes,
  editDistance,
  squash,
  closestName,
  toUpperSnake,
};
export type { Json };
