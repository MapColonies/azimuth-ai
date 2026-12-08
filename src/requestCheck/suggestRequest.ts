import { acceptedCredentials } from './auth';
import { matchBodySignature, matchSpec } from './matchSpec';
import { isPlaceholder } from './json';
import { parseRequest } from './parseRequest';
import type { HostPlaceholder } from './placeholders';
import { collectObjectShape, deref, editDistance, isObject, schemaDefault, toUpperSnake } from './schemaUtils';
import type { IndexedOperation, IndexedSpec, SpecIndex } from './specIndex';
import { isAuthName, validateRequest, type ValidationResult } from './validate';
import type { MatchResult, ParsedRequest, Problem, QueryParam, SuggestionOutcome } from './types';

interface SuggestOptions {
  hostPlaceholder: HostPlaceholder;
  /** Defaults to `<TOKEN>`. */
  tokenPlaceholder?: string;
  /** Build the suggestion even when the spec check finds no problem (the rules that need no OpenAPI spec found a wrong host or a missing token). */
  force?: boolean;
}

type CheckableMatch = Extract<MatchResult, { status: 'matched' | 'near_match' }>;

/* ---------- rendering ---------- */

/** Bodies up to this long are written on one line, longer ones are indented. */
const INLINE_BODY_MAX_LENGTH = 100;
const BODY_INDENT = 4;
const MAX_SKELETON_DEPTH = 4;

function encodeValue(value: string): string {
  return isPlaceholder(value) ? value : encodeURIComponent(value);
}

function renderQuery(query: QueryParam[]): string {
  return query.map(({ name, value }) => `${encodeURIComponent(name)}=${encodeValue(value)}`).join('&');
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function renderBody(body: unknown): string {
  const compact = JSON.stringify(body);
  return compact.length <= INLINE_BODY_MAX_LENGTH ? compact : JSON.stringify(body, null, BODY_INDENT);
}

interface Rendered {
  method: string;
  path: string;
  query: QueryParam[];
  headers: { name: string; value: string }[];
  body?: unknown;
}

function renderCurl(host: string, model: Rendered): string {
  const query = renderQuery(model.query);
  const url = `${host}${model.path}${query.length > 0 ? `?${query}` : ''}`;
  const lines = [model.method === 'GET' ? `curl --location ${shellQuote(url)}` : `curl --location --request ${model.method} ${shellQuote(url)}`];
  for (const header of model.headers) {
    lines.push(`--header ${shellQuote(`${header.name}: ${header.value}`)}`);
  }
  if (model.body !== undefined) {
    lines.push(`--data ${shellQuote(renderBody(model.body))}`);
  }
  return lines.join(' \\\n');
}

/* ---------- repairs ---------- */

function parsePointer(pointer: string): string[] {
  return pointer
    .split('/')
    .slice(1)
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function placeholderFor(name: string): string {
  return `<${toUpperSnake(name) || 'VALUE'}>`;
}

/** Fields that identify the consumer or carry a secret: their values are never echoed, even though they are not credentials in the HTTP sense. */
const SENSITIVE_NAME = /user[_-]?id|e-?mail|password|passwd|secret|token|api[_-]?key|authorization|credential/i;

/** Credential names as written without separators; a name one typo away from one of these (`tokn`, `apiKy`) is a credential too. */
const CREDENTIAL_WORDS = ['token', 'apikey', 'secret', 'password', 'passwd', 'authorization', 'credential', 'credentials', 'bearer', 'accesstoken'];
/** Short words are only matched exactly: one typo away from them is a different, common word (`auto`, `path`). */
const SHORT_CREDENTIAL_WORDS = new Set(['key', 'auth', 'pwd', 'pass', 'tkn', 'sig', 'jwt', 'cookie', 'session', 'sessionid', 'signature']);

const MIN_TYPO_LENGTH = 4;
const LONG_WORD_LENGTH = 7;
const LONG_WORD_TYPOS = 2;
const SHORT_WORD_TYPOS = 1;

/** Long words may be two edits off, short ones one. */
function isTypoOf(word: string, candidate: string): boolean {
  const allowed = word.length >= LONG_WORD_LENGTH ? LONG_WORD_TYPOS : SHORT_WORD_TYPOS;
  return editDistance(word, candidate, allowed) <= allowed;
}

/** The words of a field name: split at separators and case changes (`x-api-ky` gives x, api, ky). */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/** Names that carry a credential, spelt right or with a typo: such a value must never be echoed, whatever the spec says about the field. */
function isCredentialName(name: string): boolean {
  if (/token|api[_-]?key|authorization|secret|password|credential/i.test(name)) {
    return true;
  }
  const words = nameWords(name);
  const candidates = new Set<string>([...words, words.join('')]);
  words.slice(1).forEach((word, index) => candidates.add(`${words[index] ?? ''}${word}`));
  return [...candidates].some(
    (candidate) =>
      SHORT_CREDENTIAL_WORDS.has(candidate) || (candidate.length >= MIN_TYPO_LENGTH && CREDENTIAL_WORDS.some((word) => isTypoOf(word, candidate)))
  );
}

function isSensitiveName(name: string): boolean {
  return SENSITIVE_NAME.test(name) || isCredentialName(name);
}

function sensitivePlaceholder(name: string, token: string): string {
  return isCredentialName(name) ? token : placeholderFor(name);
}

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;
const JWT_SHAPED = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
const URL_FIELD = /url|uri|webhook|callback|host|endpoint|href|link/i;
/** `my.host.corp:8080/hook`, with no scheme. */
const SCHEMELESS_HOST = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$|^[a-z0-9.-]+:\d{2,5}(?:[/?#]\S*)?$/i;
/** In a field that is not named like a URL only the unmistakable forms count: a host with a port, or three or more dotted labels (`geo.corp.internal`). */
const STRICT_SCHEMELESS_HOST = /^(?:[a-z0-9-]+\.){2,}[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$|^[a-z0-9.-]+:\d{2,5}(?:[/?#]\S*)?$/i;

/** Values that are a host of the consumer's or a token whatever field they sit in. */
function isForeignValue(value: string, name = ''): boolean {
  const trimmed = value.trim();
  return (
    ABSOLUTE_URL.test(trimmed) ||
    JWT_SHAPED.test(trimmed) ||
    /^bearer\s+\S/i.test(trimmed) ||
    (URL_FIELD.test(name) ? SCHEMELESS_HOST : STRICT_SCHEMELESS_HOST).test(trimmed)
  );
}

/** A value that still holds a removed credential (`school <REDACTED>`, `my token <REDACTED>`). */
function holdsRedaction(value: string): boolean {
  return /<REDACTED>/i.test(value);
}

/** Replaces the values of sensitive-looking fields anywhere in a body with placeholders. */
function scrubBody(value: unknown, token: string, changes: string[], key = 'value', parent = ''): unknown {
  if (typeof value === 'string' && holdsRedaction(value)) {
    return sensitivePlaceholder(key, token); // whatever was removed from this field earlier is not echoed as <REDACTED>
  }
  if (typeof value === 'string' && isForeignValue(value, key)) {
    // a host of the consumer's (a webhook, a callback) or a token is no more to be echoed than the host they called
    const replacement =
      JWT_SHAPED.test(value.trim()) || /^bearer\s/i.test(value.trim())
        ? token
        : placeholderFor(key.toLowerCase() === 'url' && parent !== '' ? `${parent}_url` : key);
    changes.push(`replaced the ${replacement === token ? 'token' : 'URL'} in body field \`${key}\` with ${replacement}`);
    return replacement;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubBody(item, token, changes, key, parent));
  }
  if (!isObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => {
      if (isSensitiveName(name) && typeof item === 'string' && !isPlaceholder(item)) {
        const replacement = sensitivePlaceholder(name, token);
        changes.push(`replaced the value of body field \`${name}\` with ${replacement}`);
        return [name, replacement];
      }
      return [name, scrubBody(item, token, changes, name, key)];
    })
  );
}

/**
 * Drops fields the operation's schema does not declare. They pass the check (the schemas accept extra properties) but a corrected request follows the documented shape,
 * and the consumer's own extra fields (a cookie, a session) are not echoed. Only objects with declared properties and no free-form `additionalProperties` are pruned.
 */
function pruneUndeclared(spec: IndexedSpec, schema: unknown, value: unknown, changes: string[], path = '', depth = 0): void {
  const resolved = deref(spec.doc, schema);
  if (depth > MAX_SKELETON_DEPTH || !isObject(resolved)) {
    return;
  }
  if (Array.isArray(value)) {
    if (resolved.items !== undefined) {
      value.forEach((item) => pruneUndeclared(spec, resolved.items, item, changes, path, depth + 1));
    }
    return;
  }
  if (!isObject(value)) {
    return;
  }
  const shape = collectObjectShape(spec.doc, resolved);
  const known =
    Object.keys(shape.properties).length > 0 &&
    resolved.anyOf === undefined &&
    resolved.oneOf === undefined &&
    !isObject(resolved.additionalProperties);
  for (const name of Object.keys(value)) {
    if (known && !(name in shape.properties)) {
      delete value[name];
      changes.push(`removed the body field \`${path}${name}\`, which the API does not define`);
    } else {
      pruneUndeclared(spec, shape.properties[name], value[name], changes, `${path}${name}.`, depth + 1);
    }
  }
}

/** A minimal body for a schema: required properties only, placeholders for scalars. */
function skeleton(spec: IndexedSpec, schema: unknown, name: string, depth = 0): unknown {
  const resolved = deref(spec.doc, schema);
  if (depth > MAX_SKELETON_DEPTH || !isObject(resolved)) {
    return placeholderFor(name);
  }
  const shape = collectObjectShape(spec.doc, resolved);
  const types = resolved.type;
  if (types === 'array' || (types === undefined && resolved.items !== undefined)) {
    return [skeleton(spec, resolved.items, name, depth + 1)];
  }
  if (Object.keys(shape.properties).length > 0 || types === 'object') {
    const result: Record<string, unknown> = {};
    for (const required of shape.required) {
      result[required] = skeleton(spec, shape.properties[required], required, depth + 1);
    }
    return result;
  }
  return placeholderFor(name);
}

/** The schema of the value at `segments` below `schema`, following properties and array items. */
function schemaAt(spec: IndexedSpec, schema: unknown, segments: string[]): unknown {
  let current: unknown = schema;
  for (const segment of segments) {
    const resolved = deref(spec.doc, current);
    if (/^\d+$/.test(segment) && isObject(resolved) && resolved.items !== undefined) {
      current = resolved.items;
    } else {
      current = collectObjectShape(spec.doc, resolved).properties[segment];
    }
    if (current === undefined) {
      return undefined;
    }
  }
  return current;
}

function parentOf(segments: string[]): string[] {
  return segments.slice(0, Math.max(0, segments.length - 1));
}

function getAt(root: unknown, segments: string[]): unknown {
  let current = root;
  for (const segment of segments) {
    current = Array.isArray(current) ? current[Number(segment)] : isObject(current) ? current[segment] : undefined;
  }
  return current;
}

function setAt(root: unknown, segments: string[], value: unknown): void {
  const parent = getAt(root, parentOf(segments));
  const last = segments[segments.length - 1];
  if (last === undefined) {
    return;
  }
  if (Array.isArray(parent)) {
    parent[Number(last)] = value;
  } else if (isObject(parent)) {
    parent[last] = value;
  }
}

function deleteAt(root: unknown, segments: string[]): void {
  const parent = getAt(root, parentOf(segments));
  const last = segments[segments.length - 1];
  if (last !== undefined && isObject(parent)) {
    delete parent[last];
  }
}

/** What a repaired scalar became, and the note the change list carries for it when the value is a choice and not just a conversion. */
interface Repaired {
  value: unknown;
  /** Set when an invalid enum value was replaced: says which allowed value was chosen and why. */
  choice?: string;
}

/**
 * Picks the allowed value that replaces an invalid enum value. A close match (`didYouMean`: a typo, a prefix, a letter case slip) is what
 * the consumer meant, so it wins: `sort=ascending` becomes `asc`, never the default `desc` that inverts the order. The schema default is
 * used only when nothing is close (`banana`): it is the value the service uses anyway, so it never guesses a meaning. With neither, the
 * value stays a placeholder.
 */
function repairEnum(problem: Problem, schemaDefaultValue: unknown): { value: string; choice: string } | undefined {
  if (problem.didYouMean !== undefined) {
    return { value: problem.didYouMean, choice: `the closest allowed value ${problem.didYouMean}` };
  }
  const allowed = problem.expected.startsWith('one of: ') ? problem.expected.slice('one of: '.length).split(', ') : [];
  if (typeof schemaDefaultValue === 'string' || typeof schemaDefaultValue === 'number' || typeof schemaDefaultValue === 'boolean') {
    const fallback = String(schemaDefaultValue);
    if (allowed.includes(fallback)) {
      return { value: fallback, choice: `the schema default ${fallback} (no allowed value is close to the one given)` };
    }
  }
  return undefined;
}

/** Fixes a scalar the schema rejected when the intent is obvious (a number written as text), else leaves a placeholder. */
function repairScalar(problem: Problem, current: unknown, name: string, schemaDefaultValue?: unknown): Repaired {
  if (problem.type === 'bad_enum') {
    const picked = repairEnum(problem, schemaDefaultValue);
    if (picked !== undefined) {
      return picked;
    }
  }
  if (problem.type === 'bad_type') {
    if (typeof current === 'string' && /^(number|integer)/.test(problem.expected) && /^-?\d+(\.\d+)?$/.test(current.trim())) {
      return { value: Number(current) };
    }
    if (typeof current === 'string' && problem.expected === 'boolean' && (current === 'true' || current === 'false')) {
      return { value: current === 'true' };
    }
    if ((typeof current === 'number' || typeof current === 'boolean') && problem.expected === 'string') {
      return { value: String(current) };
    }
  }
  return { value: placeholderFor(name) };
}

function fixBody(spec: IndexedSpec, operation: IndexedOperation, original: unknown, problems: Problem[], changes: string[]): unknown {
  const schema = operation.body?.schema;
  let body: unknown = original === undefined ? undefined : structuredClone(original);
  const bodyProblems = problems.filter((problem) => problem.location === 'body');

  if (body === undefined) {
    if (schema !== undefined) {
      body = skeleton(spec, schema, 'body');
      changes.push('added a JSON body with the required fields');
    }
    return body;
  }

  // renames first so that a missing field is not filled in next to its misspelt twin
  for (const problem of bodyProblems.filter((item) => item.type === 'unknown_parameter')) {
    const segments = parsePointer(problem.name);
    const key = segments[segments.length - 1];
    if (key === undefined) {
      continue;
    }
    const parent = getAt(body, parentOf(segments));
    if (!isObject(parent) || !(key in parent)) {
      continue;
    }
    if (problem.didYouMean !== undefined && !(problem.didYouMean in parent)) {
      parent[problem.didYouMean] = parent[key];
      deleteAt(body, segments);
      changes.push(`renamed body field \`${key}\` to \`${problem.didYouMean}\``);
    } else {
      deleteAt(body, segments);
      changes.push(`removed body field \`${key}\``);
    }
  }
  for (const problem of bodyProblems) {
    const segments = parsePointer(problem.name);
    const name = segments[segments.length - 1] ?? 'value';
    if (problem.type === 'missing_required') {
      if (getAt(body, segments) !== undefined) {
        continue; // a rename above already supplied it
      }
      const value = skeleton(spec, schemaAt(spec, schema, segments), name);
      setAt(body, segments, value);
      changes.push(`added the required body field \`${name}\``);
    } else if (['bad_enum', 'bad_type', 'bad_format', 'bad_pattern', 'out_of_range', 'schema_mismatch'].includes(problem.type)) {
      const current = getAt(body, segments);
      if (segments.length === 0) {
        body = skeleton(spec, schema, 'body');
        changes.push(`corrected body field \`${name}\``);
        continue;
      }
      const { value: repaired, choice } = repairScalar(problem, current, name, schemaDefault(spec.doc, schemaAt(spec, schema, segments)));
      setAt(body, segments, repaired);
      const isPlaceholderValue = typeof repaired === 'string' && isPlaceholder(repaired);
      changes.push(
        choice !== undefined
          ? `corrected body field \`${name}\` to ${choice}`
          : `${isPlaceholderValue ? 'replaced' : 'corrected'} body field \`${name}\`${isPlaceholderValue ? ` with ${repaired}` : ''}`
      );
    }
  }
  return body;
}

/** The consumer's own values never reach a suggestion: redactions, tokens, absolute URLs and values of credential-like names become placeholders. */
function scrubQueryValue(name: string, value: string, token: string): string {
  if (holdsRedaction(value)) {
    return isSensitiveName(name) ? sensitivePlaceholder(name, token) : placeholderFor(name);
  }
  if (isForeignValue(value, name)) {
    return JWT_SHAPED.test(value.trim()) || /^bearer\s/i.test(value.trim()) ? token : placeholderFor(name);
  }
  if (isSensitiveName(name) && !isPlaceholder(value)) {
    return sensitivePlaceholder(name, token);
  }
  return value;
}

function fixQuery(
  spec: IndexedSpec,
  operation: IndexedOperation,
  request: ParsedRequest,
  problems: Problem[],
  token: string,
  changes: string[]
): QueryParam[] {
  const declared = operation.parameters.filter((parameter) => parameter.in === 'query');
  const queryProblems = new Map<string, Problem[]>();
  for (const problem of problems.filter((item) => item.location === 'query')) {
    queryProblems.set(problem.name, [...(queryProblems.get(problem.name) ?? []), problem]);
  }
  const givenNames = new Set(request.query.map((param) => param.name));
  const query: QueryParam[] = [];
  const present = new Set<string>();
  for (const param of request.query) {
    if (isAuthName(spec, param.name)) {
      continue; // credentials are re-added as <TOKEN>
    }
    const own = queryProblems.get(param.name) ?? [];
    const unknown = own.find((problem) => problem.type === 'unknown_parameter');
    if (unknown !== undefined) {
      if (
        isSensitiveName(param.name) ||
        (unknown.didYouMean !== undefined && (isAuthName(spec, unknown.didYouMean) || isSensitiveName(unknown.didYouMean)))
      ) {
        // a misspelt credential: its value is never carried over, the credential is sent once, as the <TOKEN> header
        changes.push(`removed query parameter \`${param.name}\` (credentials are sent as ${token} in the header)`);
      } else if (unknown.didYouMean !== undefined && !givenNames.has(unknown.didYouMean)) {
        query.push({ name: unknown.didYouMean, value: scrubQueryValue(unknown.didYouMean, param.value, token) });
        present.add(unknown.didYouMean);
        changes.push(`renamed query parameter \`${param.name}\` to \`${unknown.didYouMean}\``);
      } else {
        changes.push(`removed query parameter \`${param.name}\``);
      }
      continue;
    }
    const bad = own[0];
    let value = param.value;
    if (bad !== undefined) {
      const repaired = repairScalar(bad, param.value, param.name, schemaDefault(spec.doc, declared.find((item) => item.name === param.name)?.schema));
      value = String(repaired.value);
      changes.push(`replaced the value of \`${param.name}\` with ${value}${repaired.choice !== undefined ? ` (${repaired.choice})` : ''}`);
    } else {
      const scrubbed = scrubQueryValue(param.name, value, token);
      if (scrubbed !== value && value !== '<REDACTED>') {
        changes.push(`replaced the value of \`${param.name}\` with ${scrubbed}`);
      }
      value = scrubbed;
    }
    query.push({ name: param.name, value });
    present.add(param.name);
  }
  for (const parameter of declared) {
    if (parameter.required && !present.has(parameter.name) && !isAuthName(spec, parameter.name)) {
      query.push({ name: parameter.name, value: placeholderFor(parameter.name) });
      changes.push(`added the required query parameter \`${parameter.name}\``);
    }
  }
  return query;
}

function fixPath(validation: ValidationResult, request: ParsedRequest, match: CheckableMatch, problems: Problem[], changes: string[]): string {
  const entry = validation.entry;
  const template = match.template;
  const base = entry?.basePath ?? '';
  const filled = template.replace(/\{([^{}]+)\}/g, (_, name: string) => {
    const bad = problems.some((problem) => problem.location === 'path' && problem.name === name);
    const value = match.pathParams[name];
    if (value === undefined || bad || value === '<REDACTED>') {
      if (bad) {
        changes.push(`replaced path parameter \`${name}\` with ${placeholderFor(name)}`);
      }
      return placeholderFor(name);
    }
    return encodeValue(value);
  });
  if (match.status === 'near_match') {
    changes.push(`corrected the path \`${request.path ?? ''}\` to \`${template}\``);
  }
  return `${base}${filled}`;
}

/* ---------- public ---------- */

function explain(problems: Problem[]): string {
  return problems.map((problem) => problem.message).join(' ');
}

/** How often a suggestion is rebuilt from its own rendering: a renamed field exposes problems below it that the first check could not see. */
const MAX_REPAIR_PASSES = 3;

type Built = { text: string; shape: ParsedRequest['shape'] } | { outcome: SuggestionOutcome };

/** One repair pass: corrects what `validation` found and renders the result in the shape of the request. */
function buildOnce(request: ParsedRequest, match: CheckableMatch, validation: ValidationResult, options: SuggestOptions, changes: string[]): Built {
  const { spec, operation, problems } = validation;
  if (operation === undefined) {
    return { outcome: { reason: 'cannot_repair', explanation: explain(problems) } };
  }
  if (validation.methodAssumed && operation.method !== 'GET') {
    return {
      outcome: {
        reason: 'method_unknown',
        explanation: `A bare URL does not say which method or body is sent, and ${operation.method} ${operation.template} needs more than a URL. Paste the full curl command to get a checked correction.`,
      },
    };
  }

  const token = options.tokenPlaceholder ?? '<TOKEN>';
  const jsonProblems = problems.some((problem) => problem.type === 'invalid_json');
  if (
    request.body?.json === undefined &&
    request.body?.repairedJson === undefined &&
    request.body !== undefined &&
    request.body.fromFile !== true &&
    jsonProblems
  ) {
    return { outcome: { reason: 'cannot_repair', explanation: `${explain(problems)} The body could not be repaired automatically.` } };
  }
  if (problems.some((problem) => problem.type === 'invalid_json') && request.body?.repairedJson !== undefined) {
    changes.push('fixed the JSON syntax of the body');
  }
  if (problems.some((problem) => problem.type === 'wrong_method')) {
    changes.push(`used ${operation.method} instead of ${request.method ?? 'the given method'}`);
  }

  const path = fixPath(validation, request, match, problems, changes);
  const query = fixQuery(spec, operation, request, problems, token, changes);
  const wantsBody = operation.body !== undefined;
  const originalBody = request.body?.json ?? request.body?.repairedJson;
  const fixed = wantsBody ? fixBody(spec, operation, originalBody, problems, changes) : undefined;
  if (fixed !== undefined && operation.body?.schema !== undefined) {
    pruneUndeclared(spec, operation.body.schema, fixed, changes);
  }
  const body = fixed === undefined ? undefined : scrubBody(fixed, token, changes);
  if (!wantsBody && request.body !== undefined) {
    changes.push('removed the request body');
  }
  if (problems.some((problem) => problem.type === 'bad_content_type')) {
    changes.push('set `Content-Type: application/json`');
  }

  const host = options.hostPlaceholder.value;
  if (request.shape === 'json') {
    return { text: renderBody(body ?? {}), shape: 'json' };
  }
  // where the spec says the token goes (nothing known: as the consumer sent it, a query token for a raw URL)
  const accepted = acceptedCredentials(spec.doc);
  const queryAllowed = accepted.length === 0 || accepted.some((way) => way.in === 'query');
  const headerWay =
    accepted.find((way) => way.in === 'header' && way.name.toLowerCase() === 'x-api-key') ?? accepted.find((way) => way.in === 'header');
  const headerName = headerWay?.name.toLowerCase() === 'x-api-key' ? 'x-api-key' : headerWay?.name;
  const headerAllowed = accepted.length === 0 || headerName !== undefined;
  if (request.shape === 'url' && body === undefined && queryAllowed) {
    const withToken = [...query, { name: 'token', value: token }];
    return { text: `${host}${path}?${renderQuery(withToken)}`, shape: 'url' };
  }
  const usedTokenQuery = request.query.some((param) => param.name.toLowerCase() === 'token');
  const tokenInQuery = queryAllowed && (usedTokenQuery || !headerAllowed);
  const headers: { name: string; value: string }[] = [];
  const userIdName =
    spec.authNames.has('x-user-id') || request.headers.some((header) => header.name.toLowerCase() === 'x-user-id') ? 'x-user-id' : undefined;
  const withToken = tokenInQuery ? [...query, { name: 'token', value: token }] : query;
  if (!tokenInQuery) {
    headers.push({ name: headerName ?? 'x-api-key', value: token });
  }
  if (userIdName !== undefined) {
    headers.push({ name: userIdName, value: '<X_USER_ID>' });
  }
  if (body !== undefined) {
    headers.push({ name: 'Content-Type', value: 'application/json' });
  }
  return {
    text: renderCurl(host, { method: operation.method, path, query: withToken, headers, ...(body !== undefined ? { body } : {}) }),
    shape: 'curl',
  };
}

/**
 * Builds a corrected request in the shape the API Consumer used (raw URL or curl; a bare JSON body gets a corrected JSON body).
 *
 * Credentials become `<TOKEN>` (a `token` query parameter stays a query parameter, otherwise the `x-api-key` header is used) and the host becomes the
 * service-specific placeholder (config override, else learned from the docs, else derived from the spec id). The consumer's host, tokens and user ids are never echoed;
 * their other values (search text, coordinates) are kept unless they are the problem.
 *
 * The suggestion is rendered to text and run through the same pipeline as a pasted request (parse, match, validate). When that finds problems the
 * first check could not see (a renamed field whose value is also wrong), the rendering is repaired again, up to a few passes. It is returned only when it
 * matches the same operation with zero problems; otherwise the outcome explains why there is none.
 */
function suggestRequest(request: ParsedRequest, match: MatchResult, index: SpecIndex, options: SuggestOptions): SuggestionOutcome {
  if (match.status !== 'matched' && match.status !== 'near_match') {
    return { reason: 'not_checked', explanation: 'The request was not checked against a spec, so there is nothing to correct it against.' };
  }
  const first = validateRequest(request, match, index);
  if (first.problems.length === 0 && options.force !== true) {
    return { reason: 'no_problems', explanation: 'The request passes the check, so no correction is needed.' };
  }

  const changes: string[] = [];
  let current = request;
  let currentMatch: CheckableMatch = match;
  let validation = first;
  for (let pass = 1; ; pass += 1) {
    const built = buildOnce(current, currentMatch, validation, options, changes);
    if ('outcome' in built) {
      return built.outcome;
    }
    const rechecked = recheck(built.text, match, index);
    if (rechecked.status === 'ok') {
      return { suggestion: { shape: built.shape, text: built.text, hostPlaceholder: options.hostPlaceholder, changes } };
    }
    if (rechecked.status === 'failed' || pass >= MAX_REPAIR_PASSES) {
      return {
        reason: 'failed_recheck',
        explanation: `${explain(first.problems)} A corrected request could not be built that passes the check${rechecked.problems.length > 0 ? ` (${explain(rechecked.problems)})` : ''}.`,
      };
    }
    current = rechecked.parsed;
    currentMatch = rechecked.match;
    validation = rechecked.validation;
  }
}

type Rechecked =
  | { status: 'ok' }
  /** Matched elsewhere or no longer a request: nothing to repair. */
  | { status: 'failed'; problems: Problem[] }
  | { status: 'retry'; problems: Problem[]; parsed: ParsedRequest; match: CheckableMatch; validation: ValidationResult };

/** Runs rendered text through parse, match and validate again. */
function recheck(text: string, original: CheckableMatch, index: SpecIndex): Rechecked {
  const parsed = parseRequest(text);
  if (parsed.kind !== 'request') {
    return { status: 'failed', problems: [] };
  }
  const match = parsed.shape === 'json' ? matchBodySignature(parsed.body?.json, index) : matchSpec(parsed.path, index);
  if (match.status !== 'matched' || match.specId !== original.specId || match.template !== original.template) {
    return { status: 'failed', problems: [] };
  }
  const validation = validateRequest(parsed, match, index);
  return validation.problems.length === 0 ? { status: 'ok' } : { status: 'retry', problems: validation.problems, parsed, match, validation };
}

export { suggestRequest, recheck };
export type { SuggestOptions };
