import { Ajv, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { asObject, collectObjectShape, deref, isObject, type Json } from './schemaUtils';
import type { SpecInput } from './types';

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

interface ResolvedParameter {
  name: string;
  in: string;
  required: boolean;
  /** Absent when the parameter declares neither `schema` nor JSON `content`. */
  schema?: unknown;
  /** The value is JSON text in the URL (`content: application/json`). */
  jsonContent: boolean;
  explode?: boolean;
  /** The parameter's `example` (or its schema's), when the spec gives one. */
  example?: unknown;
}

interface IndexedBody {
  required: boolean;
  /** Schema of the `application/json` content, when the operation accepts JSON. */
  schema?: unknown;
  contentTypes: string[];
  examples: unknown[];
}

interface IndexedOperation {
  method: string;
  template: string;
  operationId?: string;
  parameters: ResolvedParameter[];
  body?: IndexedBody;
}

interface PathEntry {
  /** The template as written in the spec, e.g. `/replica/{replicaId}`. */
  template: string;
  /** Base path of the server this entry is served under (`''` when the spec lists none or only the root). */
  basePath: string;
  /** Segments of `basePath + template`. */
  segments: string[];
  operations: Map<string, IndexedOperation>;
}

interface IndexedSpec {
  id: string;
  path: string;
  title?: string;
  /** `3.0.1`, `3.1.0`, ... */
  openapiVersion: string;
  doc: Json;
  entries: PathEntry[];
  /** Names (lower case) of apiKey security schemes: credentials, never validation errors. */
  authNames: Set<string>;
  validatorFor: (key: string, schema: unknown) => ValidateFunction;
}

interface SpecIndex {
  specs: IndexedSpec[];
}

/* ---------- OpenAPI -> JSON Schema ---------- */

const SKIPPED_KEYS = new Set(['example', 'examples', 'default', 'enum', 'const']);

/**
 * Converts OpenAPI 3.0 schema dialect to what Ajv (draft-07) understands.
 * `nullable: true` becomes a `null` alternative, boolean `exclusiveMinimum`/`exclusiveMaximum` become numeric. Unknown keywords are left to Ajv's non-strict mode.
 * OpenAPI 3.1 documents already use JSON Schema, so only the harmless parts apply: the same engine validates them, and 3.1-only keywords (`$defs` aside) are ignored.
 */
function normalizeSchema(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => normalizeSchema(item));
  }
  if (!isObject(node)) {
    return node;
  }
  const copy: Json = {};
  for (const [key, value] of Object.entries(node)) {
    copy[key] = SKIPPED_KEYS.has(key) ? value : normalizeSchema(value);
  }
  if (copy.exclusiveMinimum === true && typeof copy.minimum === 'number') {
    copy.exclusiveMinimum = copy.minimum;
    delete copy.minimum;
  } else if (typeof copy.exclusiveMinimum === 'boolean') {
    delete copy.exclusiveMinimum;
  }
  if (copy.exclusiveMaximum === true && typeof copy.maximum === 'number') {
    copy.exclusiveMaximum = copy.maximum;
    delete copy.maximum;
  } else if (typeof copy.exclusiveMaximum === 'boolean') {
    delete copy.exclusiveMaximum;
  }
  if (copy.nullable === true) {
    delete copy.nullable;
    if (typeof copy.type === 'string' && copy.$ref === undefined) {
      copy.type = [copy.type, 'null'];
      if (Array.isArray(copy.enum) && !copy.enum.includes(null)) {
        copy.enum = [...(copy.enum as unknown[]), null];
      }
      return copy;
    }
    return { anyOf: [copy, { type: 'null' }] };
  }
  delete copy.nullable;
  return copy;
}

function createAjv(): Ajv {
  const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: true, verbose: true, logger: false });
  addFormats(ajv);
  return ajv;
}

/* ---------- indexing ---------- */

function resolveParameter(doc: Json, raw: unknown): ResolvedParameter | undefined {
  const parameter = asObject(deref(doc, raw));
  if (parameter === undefined || typeof parameter.name !== 'string' || typeof parameter.in !== 'string') {
    return undefined;
  }
  let schema: unknown = parameter.schema;
  let jsonContent = false;
  const content = asObject(parameter.content);
  if (schema === undefined && content !== undefined) {
    const json = asObject(content['application/json']);
    schema = json?.schema;
    jsonContent = true;
  }
  return {
    name: parameter.name,
    in: parameter.in,
    required: parameter.required === true || parameter.in === 'path',
    ...(schema !== undefined ? { schema } : {}),
    jsonContent,
    ...(typeof parameter.explode === 'boolean' ? { explode: parameter.explode } : {}),
    ...(parameter.example !== undefined || asObject(schema)?.example !== undefined
      ? { example: parameter.example ?? asObject(schema)?.example }
      : {}),
  };
}

function resolveBody(doc: Json, raw: unknown): IndexedBody | undefined {
  const body = asObject(deref(doc, raw));
  const content = asObject(body?.content);
  if (body === undefined || content === undefined) {
    return undefined;
  }
  const json = Object.entries(content).find(([type]) => /^application\/(?:[\w.+-]*\+)?json/i.test(type));
  const mediaType = asObject(json?.[1]);
  const examples: unknown[] = [];
  if (mediaType?.example !== undefined) {
    examples.push(mediaType.example);
  }
  const named = asObject(mediaType?.examples);
  if (named !== undefined) {
    for (const entry of Object.values(named)) {
      const value = asObject(deref(doc, entry))?.value;
      if (value !== undefined) {
        examples.push(value);
      }
    }
  }
  return {
    required: body.required === true,
    ...(mediaType?.schema !== undefined ? { schema: mediaType.schema } : {}),
    contentTypes: Object.keys(content),
    examples,
  };
}

function serverBasePaths(doc: Json): string[] {
  const servers = Array.isArray(doc.servers) ? doc.servers : [];
  const bases = new Set<string>();
  for (const server of servers) {
    const url = asObject(server)?.url;
    if (typeof url !== 'string') {
      continue;
    }
    const pathStart = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/]*(\/.*)?$/i.exec(url);
    const base = (pathStart !== null ? (pathStart[1] ?? '') : url.startsWith('/') ? url : '').replace(/\/+$/, '');
    bases.add(base);
  }
  return bases.size > 0 ? [...bases] : [''];
}

function splitSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment.length > 0);
}

function buildSpec(input: SpecInput): IndexedSpec {
  const doc = input.spec;
  const paths = asObject(doc.paths) ?? {};
  const bases = serverBasePaths(doc);
  const entries: PathEntry[] = [];

  for (const [template, rawItem] of Object.entries(paths)) {
    const item = asObject(rawItem);
    if (item === undefined) {
      continue;
    }
    const shared = (Array.isArray(item.parameters) ? item.parameters : []).map((parameter) => resolveParameter(doc, parameter));
    const operations = new Map<string, IndexedOperation>();
    for (const method of HTTP_METHODS) {
      const operation = asObject(item[method]);
      if (operation === undefined) {
        continue;
      }
      const own = (Array.isArray(operation.parameters) ? operation.parameters : []).map((parameter) => resolveParameter(doc, parameter));
      const merged = new Map<string, ResolvedParameter>();
      for (const parameter of [...shared, ...own]) {
        if (parameter !== undefined) {
          merged.set(`${parameter.in}:${parameter.name}`, parameter);
        }
      }
      const body = resolveBody(doc, operation.requestBody);
      operations.set(method.toUpperCase(), {
        method: method.toUpperCase(),
        template,
        ...(typeof operation.operationId === 'string' ? { operationId: operation.operationId } : {}),
        parameters: [...merged.values()],
        ...(body !== undefined ? { body } : {}),
      });
    }
    // the bare template too: deployments often mount a service without the base path the spec lists
    for (const basePath of [...new Set([...bases, ''])]) {
      entries.push({ template, basePath, segments: splitSegments(`${basePath}${template}`), operations });
    }
  }

  const authNames = new Set<string>();
  const schemes = asObject(asObject(doc.components)?.securitySchemes) ?? {};
  for (const scheme of Object.values(schemes)) {
    const resolved = asObject(deref(doc, scheme));
    if (resolved?.type === 'apiKey' && typeof resolved.name === 'string') {
      authNames.add(resolved.name.toLowerCase());
    }
  }
  for (const key of Object.keys(schemes)) {
    authNames.add(key.toLowerCase());
  }

  const components = normalizeSchema(doc.components);
  const ajv = createAjv();
  const cache = new Map<string, ValidateFunction>();
  const validatorFor = (key: string, schema: unknown): ValidateFunction => {
    let validator = cache.get(key);
    if (validator === undefined) {
      const normalized = normalizeSchema(schema);
      const root = isObject(normalized) ? { ...normalized, components } : { components };
      validator = ajv.compile(root);
      cache.set(key, validator);
    }
    return validator;
  };

  const info = asObject(doc.info);
  const title = input.title ?? (typeof info?.title === 'string' ? info.title : undefined);
  return {
    id: input.id,
    path: input.path,
    ...(title !== undefined ? { title } : {}),
    openapiVersion: typeof doc.openapi === 'string' ? doc.openapi : 'unknown',
    doc,
    entries,
    authNames,
    validatorFor,
  };
}

/** Indexes the specs once: path templates, resolved parameters and body schemas. Compilation of Ajv validators is lazy. */
function buildSpecIndex(inputs: SpecInput[]): SpecIndex {
  return { specs: inputs.map((input) => buildSpec(input)) };
}

/** Top-level property names of the JSON body of an operation, used to recognise a bare JSON body. */
function bodyProperties(spec: IndexedSpec, operation: IndexedOperation): string[] {
  if (operation.body?.schema === undefined) {
    return [];
  }
  return Object.keys(collectObjectShape(spec.doc, operation.body.schema).properties);
}

export { buildSpecIndex, bodyProperties, normalizeSchema, HTTP_METHODS };
export type { IndexedSpec, IndexedOperation, PathEntry, ResolvedParameter, IndexedBody, SpecIndex };
