import type { ErrorObject } from 'ajv';
import { isPlaceholder } from './json';
import { asObject, closestName, collectObjectShape, deref, effectiveTypes, isObject, type Json } from './schemaUtils';
import type { IndexedOperation, IndexedSpec, PathEntry, ResolvedParameter, SpecIndex } from './specIndex';
import type { MatchResult, ParsedRequest, Problem, ProblemLocation, ProblemType } from './types';

const NUMBER_TEXT = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** Credentials never count as validation errors, whether or not the spec declares them. */
const ALWAYS_AUTH = new Set(['token', 'x-api-key', 'authorization', 'api_key', 'apikey', 'api-key', 'access_token', 'x-access-token']);

interface ValidationResult {
  spec: IndexedSpec;
  entry?: PathEntry;
  operation?: IndexedOperation;
  /** The method the request was checked as (the request's own, or the one the spec offers when it was wrong or not given). */
  method?: string;
  problems: Problem[];
  notes: string[];
  /** The request did not state its method (a bare URL), so the method was not held against it. */
  methodAssumed: boolean;
}

function isAuthName(spec: IndexedSpec, name: string): boolean {
  const lower = name.toLowerCase();
  return ALWAYS_AUTH.has(lower) || spec.authNames.has(lower);
}

/* ---------- wording ---------- */

const TRUNCATE_AFTER = 40;
const TRUNCATED_LENGTH = 37;
const MAX_TYPO_DEPTH = 6;
/** `nullable` compiles to an anyOf of the real schema and null. */
const NULLABLE_BRANCHES = 2;

function describeValue(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  if (isObject(value)) {
    return 'an object';
  }
  if (typeof value === 'string') {
    return value.length > TRUNCATE_AFTER ? `"${value.slice(0, TRUNCATED_LENGTH)}..."` : `"${value}"`;
  }
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value);
}

/** Text the consumer wrote in a URL: numbers stay bare, everything else is quoted. */
function describeText(raw: string): string {
  return NUMBER_TEXT.test(raw.trim()) ? raw.trim() : describeValue(raw);
}

function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return 'integer';
  }
  return typeof value;
}

const FORMAT_WORDS: Record<string, string> = {
  uuid: 'a UUID (e.g. 4ac9cb81-8d6c-425d-b808-0c868bbaa97c)',
  'date-time': 'an ISO 8601 date-time (e.g. 2023-05-08T17:44:01Z)',
  date: 'an ISO 8601 date (e.g. 2023-05-08)',
  uri: 'a URI',
  email: 'an email address',
};

function pointerToDisplay(pointer: string): string {
  if (pointer === '') {
    return 'the request body';
  }
  const display = pointer
    .split('/')
    .slice(1)
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((text, part) => (/^\d+$/.test(part) ? `${text}[${part}]` : text === '' ? part : `${text}.${part}`), '');
  return `\`${display}\``;
}

function subject(location: ProblemLocation, name: string): string {
  switch (location) {
    case 'query':
      return `Query parameter \`${name}\``;
    case 'path':
      return `Path parameter \`${name}\``;
    case 'header':
      return `Header \`${name}\``;
    case 'body':
      return name === '' ? 'The request body' : `Body field ${pointerToDisplay(name)}`;
    case 'url':
    case 'method':
    case 'host':
    case 'message':
      return `\`${name}\``;
  }
}

function operationLabel(operation: IndexedOperation): string {
  return `${operation.method} ${operation.template}`;
}

/* ---------- ajv errors -> problems ---------- */

const RANGE_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
  'multipleOf',
]);

function rangeExpectation(error: ErrorObject): string {
  const params = error.params as Record<string, unknown>;
  const limit = String(params.limit);
  switch (error.keyword) {
    case 'minimum':
      return `a value >= ${limit}`;
    case 'maximum':
      return `a value <= ${limit}`;
    case 'exclusiveMinimum':
      return `a value > ${limit}`;
    case 'exclusiveMaximum':
      return `a value < ${limit}`;
    case 'minLength':
      return `at least ${limit} characters`;
    case 'maxLength':
      return `at most ${limit} characters`;
    case 'minItems':
      return `at least ${limit} items`;
    case 'maxItems':
      return `at most ${limit} items`;
    case 'minProperties':
      return `at least ${limit} properties`;
    case 'maxProperties':
      return `at most ${limit} properties`;
    default:
      return `a multiple of ${limit}`;
  }
}

interface ErrorContext {
  location: ProblemLocation;
  /** For query/path/header values: the parameter name. Body errors derive the name from the JSON pointer. */
  parameterName?: string;
  /** For query/path/header values: the text the consumer wrote. */
  rawValue?: string;
  operation: IndexedOperation;
}

function toProblem(error: ErrorObject, context: ErrorContext): Problem | undefined {
  const params = error.params as Record<string, unknown>;
  const isBody = context.location === 'body';
  let pointer = error.instancePath;
  let type: ProblemType;
  let expected: string;
  let actual = context.rawValue !== undefined ? describeText(context.rawValue) : describeValue(error.data);

  switch (error.keyword) {
    case 'required': {
      pointer = `${pointer}/${String(params.missingProperty)}`;
      type = 'missing_required';
      expected = 'present';
      actual = '';
      break;
    }
    case 'additionalProperties': {
      pointer = `${pointer}/${String(params.additionalProperty)}`;
      type = 'unknown_parameter';
      expected = 'a documented property';
      actual = '';
      break;
    }
    case 'type': {
      type = 'bad_type';
      expected = String(Array.isArray(params.type) ? (params.type as string[]).join(' or ') : params.type);
      actual = context.rawValue !== undefined ? describeText(context.rawValue) : `${describeValue(error.data)} (${describeType(error.data)})`;
      break;
    }
    case 'enum': {
      type = 'bad_enum';
      expected = `one of: ${(params.allowedValues as unknown[]).map((value) => String(value)).join(', ')}`;
      actual = context.rawValue !== undefined ? describeText(context.rawValue) : describeValue(error.data);
      break;
    }
    case 'const': {
      type = 'bad_enum';
      expected = `one of: ${String(params.allowedValue)}`;
      break;
    }
    case 'format': {
      type = 'bad_format';
      const format = String(params.format);
      expected = FORMAT_WORDS[format] ?? `format ${format}`;
      break;
    }
    case 'pattern': {
      type = 'bad_pattern';
      expected = `a value matching ${String(params.pattern)}`;
      break;
    }
    case 'anyOf':
    case 'oneOf':
    case 'not':
    case 'if':
    case 'uniqueItems':
    case 'dependencies':
    case 'dependentRequired': {
      type = 'schema_mismatch';
      expected = error.keyword === 'uniqueItems' ? 'unique items' : 'one of the documented shapes';
      break;
    }
    default: {
      if (RANGE_KEYWORDS.has(error.keyword)) {
        type = 'out_of_range';
        expected = rangeExpectation(error);
        break;
      }
      type = 'schema_mismatch';
      expected = error.message ?? 'a value that satisfies the schema';
    }
  }

  const name = isBody ? pointer : (context.parameterName ?? '');
  const who = subject(context.location, name);
  const operation = operationLabel(context.operation);
  let message: string;
  switch (type) {
    case 'missing_required':
      message = `${who} is required by ${operation} but missing.`;
      break;
    case 'unknown_parameter':
      message = `${who} is not defined for ${operation}.`;
      break;
    case 'bad_type':
    case 'bad_enum':
    case 'bad_format':
    case 'bad_pattern':
    case 'out_of_range':
      message = `${who} must be ${expected} but is ${actual}.`;
      break;
    case 'schema_mismatch':
    default:
      message = `${who} does not match ${operation}: ${error.message ?? 'schema mismatch'}.`;
  }
  return { type, location: context.location, name, expected, actual, message };
}

function isNullBranch(branch: unknown): boolean {
  return isObject(branch) && branch.type === 'null';
}

/**
 * Ajv reports every failed branch of an anyOf/oneOf next to the combined error. For `nullable` (compiled to `anyOf [X, null]`) the
 * real problem is what is wrong with X; for a genuine union one combined error is clearer than a list of branch errors.
 */
function condense(errors: ErrorObject[]): ErrorObject[] {
  const groups = errors.filter((error) => error.keyword === 'anyOf' || error.keyword === 'oneOf');
  let remaining = errors;
  for (const group of groups) {
    const inside = (error: ErrorObject): boolean => error !== group && error.instancePath.startsWith(group.instancePath);
    const branches = Array.isArray(group.schema) ? (group.schema as unknown[]) : [];
    const nullable = group.keyword === 'anyOf' && branches.length === NULLABLE_BRANCHES && branches.some((branch) => isNullBranch(branch));
    remaining = nullable
      ? remaining.filter((error) => error !== group && !(inside(error) && error.keyword === 'type' && isNullBranch(error.parentSchema)))
      : remaining.filter((error) => error === group || !inside(error));
  }
  return remaining;
}

function placeholderPointers(value: unknown, pointer = '', found: string[] = []): string[] {
  if (typeof value === 'string') {
    if (isPlaceholder(value)) {
      found.push(pointer);
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, position) => placeholderPointers(item, `${pointer}/${position}`, found));
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      placeholderPointers(item, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, found);
    }
  }
  return found;
}

/* ---------- values (path, query, header) ---------- */

function coerceScalar(types: Set<string>, raw: string): unknown {
  if ((types.has('number') || types.has('integer')) && !types.has('string') && NUMBER_TEXT.test(raw.trim())) {
    return Number(raw);
  }
  if (types.has('boolean') && !types.has('string') && (raw === 'true' || raw === 'false')) {
    return raw === 'true';
  }
  return raw;
}

function coerceValue(doc: Json, schema: unknown, rawValues: string[], parameter: ResolvedParameter): { value: unknown; badJson?: boolean } {
  const types = effectiveTypes(doc, schema);
  const raw = rawValues[rawValues.length - 1] ?? '';
  if (types.has('array')) {
    const itemSchema = asObject(deref(doc, schema))?.items;
    const itemTypes = effectiveTypes(doc, itemSchema);
    const parts = rawValues.length === 1 ? raw.split(',') : rawValues;
    return { value: parts.map((part) => coerceScalar(itemTypes, part)) };
  }
  if (parameter.jsonContent || (types.has('object') && !types.has('string'))) {
    try {
      return { value: JSON.parse(raw) as unknown };
    } catch {
      return { value: raw, badJson: true };
    }
  }
  return { value: coerceScalar(types, raw) };
}

function validateParameterValue(
  spec: IndexedSpec,
  operation: IndexedOperation,
  parameter: ResolvedParameter,
  rawValues: string[],
  location: ProblemLocation
): Problem[] {
  if (parameter.schema === undefined || rawValues.every((value) => isPlaceholder(value))) {
    return [];
  }
  const raw = rawValues[rawValues.length - 1] ?? '';
  const { value, badJson } = coerceValue(spec.doc, parameter.schema, rawValues, parameter);
  if (badJson === true) {
    return [
      {
        type: 'bad_type',
        location,
        name: parameter.name,
        expected: 'a JSON value',
        actual: describeValue(raw),
        message: `${subject(location, parameter.name)} must be valid JSON text but is ${describeValue(raw)}.`,
      },
    ];
  }
  if (rawValues.length > 1 && !effectiveTypes(spec.doc, parameter.schema).has('array')) {
    return [
      {
        type: 'bad_type',
        location,
        name: parameter.name,
        expected: 'a single value',
        actual: rawValues.map((item) => describeValue(item)).join(', '),
        message: `${subject(location, parameter.name)} is given ${rawValues.length} times but ${operationLabel(operation)} takes one value.`,
      },
    ];
  }
  const validator = spec.validatorFor(`param:${operation.template}:${operation.method}:${location}:${parameter.name}`, parameter.schema);
  validator(value);
  const errors = condense(validator.errors ?? []);
  return errors
    .map((error) => toProblem(error, { location, parameterName: parameter.name, rawValue: error.instancePath === '' ? raw : undefined, operation }))
    .filter((problem): problem is Problem => problem !== undefined)
    .map((problem) => withEnumHint(problem, raw));
}

function withEnumHint(problem: Problem, raw: string): Problem {
  if (problem.type !== 'bad_enum' || !problem.expected.startsWith('one of: ')) {
    return problem;
  }
  const options = problem.expected.slice('one of: '.length).split(', ');
  const close = closestName(raw, options);
  return close !== undefined ? { ...problem, didYouMean: close } : problem;
}

/* ---------- body ---------- */

function bodyProblems(spec: IndexedSpec, operation: IndexedOperation, instance: unknown): Problem[] {
  const schema = operation.body?.schema;
  if (schema === undefined) {
    return [];
  }
  const validator = spec.validatorFor(`body:${operation.template}:${operation.method}`, schema);
  validator(instance);
  const skipped = placeholderPointers(instance);
  const errors = condense(validator.errors ?? []).filter((error) => {
    const target = error.keyword === 'required' || error.keyword === 'additionalProperties' ? undefined : error.instancePath;
    return target === undefined || !skipped.some((pointer) => pointer === target);
  });
  const typos = typoProblems(spec, operation, schema, instance);
  const typoNames = new Set(typos.map((problem) => problem.name));
  const problems = errors
    .map((error) => toProblem(error, { location: 'body', operation }))
    .filter((problem): problem is Problem => problem !== undefined)
    // an additionalProperties error for a key the typo pass also found is reported once, with the suggestion
    .filter((problem) => !(problem.type === 'unknown_parameter' && typoNames.has(problem.name)));
  return [...problems.map((problem) => withEnumHint(problem, problem.actual.replace(/^"|"$/g, ''))), ...typos];
}

/** Flags keys that are not declared but look like a misspelt declared key that is absent (`position` for `positions`). */
function typoProblems(spec: IndexedSpec, operation: IndexedOperation, schema: unknown, instance: unknown, pointer = '', depth = 0): Problem[] {
  if (depth > MAX_TYPO_DEPTH) {
    return [];
  }
  const problems: Problem[] = [];
  const resolved = deref(spec.doc, schema);
  if (Array.isArray(instance)) {
    const items = asObject(resolved)?.items;
    instance.forEach((item, position) => problems.push(...typoProblems(spec, operation, items, item, `${pointer}/${position}`, depth + 1)));
    return problems;
  }
  if (!isObject(instance)) {
    return problems;
  }
  const shape = collectObjectShape(spec.doc, resolved);
  const declared = Object.keys(shape.properties);
  if (declared.length === 0) {
    return problems;
  }
  const absent = declared.filter((name) => !(name in instance));
  for (const [key, value] of Object.entries(instance)) {
    const propertySchema = shape.properties[key];
    if (propertySchema !== undefined) {
      problems.push(...typoProblems(spec, operation, propertySchema, value, `${pointer}/${key}`, depth + 1));
    } else {
      const guess = closestName(key, absent);
      if (guess !== undefined) {
        const name = `${pointer}/${key}`;
        problems.push({
          type: 'unknown_parameter',
          location: 'body',
          name,
          expected: 'a documented property',
          actual: '',
          message: `${subject('body', name)} is not defined for ${operationLabel(operation)}. Did you mean \`${guess}\`?`,
          didYouMean: guess,
        });
      }
    }
  }
  return problems;
}

/* ---------- operation selection ---------- */

function chooseOperation(
  entry: PathEntry,
  request: ParsedRequest,
  match: MatchResult
): { operation?: IndexedOperation; wrongMethod?: Problem; assumed: boolean; notes: string[] } {
  const notes: string[] = [];
  const methods = [...entry.operations.keys()];
  const fallback = (): IndexedOperation | undefined => {
    const withBody = [...entry.operations.values()].filter((operation) => operation.body !== undefined);
    const withoutBody = [...entry.operations.values()].filter((operation) => operation.body === undefined);
    return (request.body !== undefined ? withBody[0] : withoutBody[0]) ?? entry.operations.values().next().value;
  };

  if (match.status === 'matched' && match.via === 'body_signature' && match.method !== undefined) {
    return { operation: entry.operations.get(match.method), assumed: false, notes };
  }

  const methodNotStated = request.method === undefined || (request.methodInferred === true && request.shape !== 'curl');
  if (methodNotStated && request.body !== undefined) {
    // a body was sent: when exactly one method of the path takes a body, that is the method the request means
    const withBody = [...entry.operations.values()].filter((operation) => operation.body !== undefined);
    const [only] = withBody;
    if (only !== undefined && withBody.length === 1) {
      notes.push(
        `The method was not given; ${only.method} is the only method of ${entry.template} that takes a body, so ${only.method} was assumed.`
      );
      return { operation: only, assumed: false, notes };
    }
  }

  const assumed = methodNotStated;
  if (assumed) {
    const operation = entry.operations.get('GET') ?? fallback();
    if (operation !== undefined && operation.method !== 'GET') {
      notes.push(
        `The method was not given; ${operation.method} is the only way to call ${entry.template}, so the method was not held against the request.`
      );
    } else {
      notes.push('The method was not given, so GET was assumed.');
    }
    return { operation, assumed: true, notes };
  }

  const method = (request.method ?? 'GET').toUpperCase();
  const exact = entry.operations.get(method);
  if (exact !== undefined) {
    return { operation: exact, assumed: false, notes };
  }
  const operation = fallback();
  const hint = request.methodInferred === true ? ` (curl sends ${method} when neither -X nor a body is given)` : '';
  const wrongMethod: Problem = {
    type: 'wrong_method',
    location: 'method',
    name: method,
    expected: `one of: ${methods.join(', ')}`,
    actual: method,
    message: `${entry.template} does not accept ${method}${hint}; the documented ${methods.length === 1 ? 'method is' : 'methods are'} ${methods.join(', ')}.`,
    ...(operation !== undefined ? { didYouMean: operation.method } : {}),
  };
  return { operation, wrongMethod, assumed: false, notes };
}

/* ---------- public ---------- */

/**
 * Validates a request against the one operation the match identified.
 *
 * Reports an unknown path (near miss), a wrong method, path/query parameters (unknown, missing required, type, enum, format and range) and the JSON body
 * against the operation's schema (Ajv; OpenAPI 3.0 `nullable` and `$ref` handled). Credentials (`token`, `x-api-key`, `Authorization` and the spec's apiKey names)
 * are never errors, and `<PLACEHOLDER>` values are not held to their type.
 */
function validateRequest(
  request: ParsedRequest,
  match: Extract<MatchResult, { status: 'matched' | 'near_match' }>,
  index: SpecIndex
): ValidationResult {
  const spec = index.specs.find((candidate) => candidate.id === match.specId);
  if (spec === undefined) {
    throw new Error(`unknown spec ${match.specId}`);
  }
  const entry = spec.entries.find((candidate) => candidate.template === match.template);
  const problems: Problem[] = [];
  const notes: string[] = [];
  if (entry === undefined) {
    return { spec, problems, notes, methodAssumed: false };
  }

  if (match.status === 'near_match') {
    problems.push({
      type: 'unknown_path',
      location: 'url',
      name: request.path ?? '',
      expected: match.template,
      actual: request.path ?? '',
      message: `\`${request.path ?? ''}\` is not a documented path; the closest one is \`${match.template}\`.`,
      didYouMean: match.template,
    });
  }

  const chosen = chooseOperation(entry, request, match);
  notes.push(...chosen.notes);
  if (chosen.wrongMethod !== undefined) {
    problems.push(chosen.wrongMethod);
  }
  const operation = chosen.operation;
  if (operation === undefined) {
    return { spec, entry, problems, notes, methodAssumed: chosen.assumed };
  }

  /* path parameters */
  for (const parameter of operation.parameters.filter((item) => item.in === 'path')) {
    const value = match.pathParams[parameter.name];
    if (value !== undefined) {
      problems.push(...validateParameterValue(spec, operation, parameter, [value], 'path'));
    }
  }

  /* query parameters */
  const queryByName = new Map<string, string[]>();
  for (const { name, value } of request.query) {
    queryByName.set(name, [...(queryByName.get(name) ?? []), value]);
  }
  const declaredQuery = operation.parameters.filter((item) => item.in === 'query');
  const declaredNames = declaredQuery.map((parameter) => parameter.name);
  for (const [name, values] of queryByName) {
    const parameter = declaredQuery.find((item) => item.name === name);
    if (parameter !== undefined) {
      problems.push(...validateParameterValue(spec, operation, parameter, values, 'query'));
    } else if (!isAuthName(spec, name)) {
      const guess = closestName(
        name,
        declaredNames.filter((candidate) => !queryByName.has(candidate))
      );
      const known = declaredNames.filter((candidate) => !isAuthName(spec, candidate));
      problems.push({
        type: 'unknown_parameter',
        location: 'query',
        name,
        expected: known.length > 0 ? `one of: ${known.join(', ')}` : 'no query parameters',
        actual: values.join(','),
        message:
          `Query parameter \`${name}\` is not defined for ${operationLabel(operation)}.` +
          (guess !== undefined
            ? ` Did you mean \`${guess}\`?`
            : known.length > 0
              ? ` The documented query parameters are: ${known.join(', ')}.`
              : ' It takes no query parameters.'),
        ...(guess !== undefined ? { didYouMean: guess } : {}),
      });
    }
  }
  for (const parameter of declaredQuery) {
    if (parameter.required && !queryByName.has(parameter.name) && !isAuthName(spec, parameter.name)) {
      const typo = problems.find(
        (problem) => problem.type === 'unknown_parameter' && problem.location === 'query' && problem.didYouMean === parameter.name
      );
      problems.push({
        type: 'missing_required',
        location: 'query',
        name: parameter.name,
        expected: 'present',
        actual: '',
        message: `Query parameter \`${parameter.name}\` is required by ${operationLabel(operation)} but missing${typo !== undefined ? ` (\`${typo.name}\` looks like a misspelling of it)` : ''}.`,
      });
    }
  }

  /* header parameters (credentials excluded) */
  for (const parameter of operation.parameters.filter((item) => item.in === 'header' && !isAuthName(spec, item.name))) {
    const header = request.headers.find((item) => item.name.toLowerCase() === parameter.name.toLowerCase());
    if (header !== undefined) {
      problems.push(...validateParameterValue(spec, operation, parameter, [header.value], 'header'));
    } else if (parameter.required && request.shape === 'curl') {
      problems.push({
        type: 'missing_required',
        location: 'header',
        name: parameter.name,
        expected: 'present',
        actual: '',
        message: `Header \`${parameter.name}\` is required by ${operationLabel(operation)} but missing.`,
      });
    }
  }

  /* body */
  problems.push(...checkBody(spec, operation, request, chosen.assumed, notes));

  return { spec, entry, operation, method: operation.method, problems, notes, methodAssumed: chosen.assumed };
}

function jsonContentTypes(operation: IndexedOperation): boolean {
  return (operation.body?.contentTypes ?? []).some((type) => /json/i.test(type));
}

function checkBody(spec: IndexedSpec, operation: IndexedOperation, request: ParsedRequest, assumed: boolean, notes: string[]): Problem[] {
  const body = request.body;
  const expected = operation.body;
  const label = operationLabel(operation);

  if (expected === undefined) {
    if (body !== undefined && !assumed) {
      return [
        {
          type: 'unknown_parameter',
          location: 'body',
          name: '',
          expected: 'no request body',
          actual: body.raw.length > TRUNCATE_AFTER ? `${body.raw.slice(0, TRUNCATED_LENGTH)}...` : body.raw,
          message: `${label} takes no request body.`,
        },
      ];
    }
    if (body !== undefined) {
      notes.push(`A body was pasted, but ${label} takes none and the method was not given, so the body was not checked.`);
    }
    return [];
  }

  if (body === undefined) {
    if (assumed) {
      notes.push('No body was provided, so the request body was not checked.');
      return [];
    }
    const schemaRequired = expected.schema !== undefined && collectObjectShape(spec.doc, expected.schema).required.length > 0;
    if (expected.required || schemaRequired) {
      return [
        {
          type: 'missing_required',
          location: 'body',
          name: '',
          expected: 'a JSON request body',
          actual: '',
          message: `${label} needs a JSON request body but the request has none.`,
        },
      ];
    }
    return [];
  }

  if (body.fromFile === true) {
    notes.push('The body is read from a file, so it could not be checked.');
    return [];
  }

  const problems: Problem[] = [];
  const jsonOnly = jsonContentTypes(operation);
  if (jsonOnly && request.shape === 'curl') {
    const contentType = body.contentType;
    if (contentType === undefined) {
      problems.push({
        type: 'bad_content_type',
        location: 'header',
        name: 'Content-Type',
        expected: 'application/json',
        actual: 'none (curl -d sends application/x-www-form-urlencoded)',
        message: `${label} expects \`Content-Type: application/json\` but the request sets none; curl then sends application/x-www-form-urlencoded.`,
      });
    } else if (!/json/i.test(contentType)) {
      problems.push({
        type: 'bad_content_type',
        location: 'header',
        name: 'Content-Type',
        expected: 'application/json',
        actual: contentType,
        message: `${label} expects \`Content-Type: application/json\` but the request sends \`${contentType}\`.`,
      });
    }
  }

  if (body.json === undefined) {
    problems.push({
      type: 'invalid_json',
      location: 'body',
      name: '',
      expected: 'valid JSON',
      actual: body.jsonError ?? 'not JSON',
      message: `The request body is not valid JSON (${body.jsonError ?? 'not JSON'}).`,
    });
  }
  const instance = body.json ?? body.repairedJson;
  if (instance !== undefined) {
    problems.push(...bodyProblems(spec, operation, instance));
  }
  return problems;
}

export { validateRequest, isAuthName, operationLabel, describeValue };
export type { ValidationResult };
