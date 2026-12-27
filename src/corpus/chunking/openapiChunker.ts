import type { CorpusOpenApiSpec } from '../types';
import type { ChunkGroup, ChunkUnit } from './chunker';

type JsonObject = Record<string, unknown>;

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
// how deep nested schemas are expanded; deeper ones are named only
const MAX_SCHEMA_DEPTH = 4;
const MAX_DESCRIPTION_LENGTH = 200;
const INDENT = '  ';

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function shorten(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_DESCRIPTION_LENGTH ? `${oneLine.slice(0, MAX_DESCRIPTION_LENGTH - 1)}…` : oneLine;
}

/** Resolves a local `#/a/b` JSON pointer; external references are left unresolved. */
function resolveRef(doc: JsonObject, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  let node: unknown = doc;
  for (const rawKey of ref.slice('#/'.length).split('/')) {
    const key = rawKey.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObject(node)) {
      return undefined;
    }
    node = node[key];
  }
  return node;
}

function refName(ref: string): string {
  return ref.split('/').pop() ?? ref;
}

/** A compact, TypeScript-like rendering of a JSON schema, e.g. `{ positions*: array of { latitude*: number(double) } }`. */
function renderSchema(schema: unknown, doc: JsonObject, depth = 0, seen: ReadonlySet<string> = new Set()): string {
  if (!isObject(schema)) {
    return 'any';
  }
  if (typeof schema.$ref === 'string') {
    const name = refName(schema.$ref);
    if (seen.has(schema.$ref) || depth >= MAX_SCHEMA_DEPTH) {
      return name;
    }
    return renderSchema(resolveRef(doc, schema.$ref), doc, depth, new Set([...seen, schema.$ref]));
  }
  for (const combiner of ['oneOf', 'anyOf'] as const) {
    const options = schema[combiner];
    if (Array.isArray(options)) {
      return `one of (${options.map((option) => renderSchema(option, doc, depth + 1, seen)).join(' | ')})`;
    }
  }
  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf.map((part) => renderSchema(part, doc, depth, seen));
    const rendered = parts.length === 1 ? (parts[0] as string) : `all of (${parts.join(' & ')})`;
    return withModifiers(rendered, schema);
  }
  if (Array.isArray(schema.enum)) {
    return withModifiers(schema.enum.map((value) => JSON.stringify(value)).join(' | '), schema);
  }
  if (schema.type === 'array') {
    return withModifiers(`array of ${renderSchema(schema.items, doc, depth + 1, seen)}`, schema);
  }
  if (schema.type === 'object' || isObject(schema.properties)) {
    return withModifiers(renderObject(schema, doc, depth, seen), schema);
  }
  const type = typeof schema.type === 'string' ? schema.type : 'any';
  return withModifiers(typeof schema.format === 'string' ? `${type}(${schema.format})` : type, schema);
}

function renderObject(schema: JsonObject, doc: JsonObject, depth: number, seen: ReadonlySet<string>): string {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const pad = INDENT.repeat(depth + 1);
  const lines = Object.entries(properties).map(([name, property]) => {
    const description = isObject(property) ? asString(property.description) : undefined;
    const marker = required.has(name) ? '*' : '';
    return `${pad}${name}${marker}: ${renderSchema(property, doc, depth + 1, seen)}${description !== undefined ? ` // ${shorten(description)}` : ''}`;
  });
  if (isObject(schema.additionalProperties)) {
    lines.push(`${pad}[key: string]: ${renderSchema(schema.additionalProperties, doc, depth + 1, seen)}`);
  }
  return lines.length === 0 ? 'object' : `{\n${lines.join('\n')}\n${INDENT.repeat(depth)}}`;
}

function withModifiers(rendered: string, schema: JsonObject): string {
  const notes: string[] = [];
  if (schema.nullable === true) {
    notes.push('nullable');
  }
  if (schema.default !== undefined) {
    notes.push(`default ${JSON.stringify(schema.default)}`);
  }
  for (const key of ['minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'pattern'] as const) {
    if (schema[key] !== undefined) {
      notes.push(`${key} ${JSON.stringify(schema[key])}`);
    }
  }
  return notes.length > 0 ? `${rendered} (${notes.join(', ')})` : rendered;
}

function deref(value: unknown, doc: JsonObject): unknown {
  return isObject(value) && typeof value.$ref === 'string' ? resolveRef(doc, value.$ref) : value;
}

function renderParameters(parameters: unknown[], doc: JsonObject): string | undefined {
  const lines = parameters.map((raw) => {
    const parameter = deref(raw, doc);
    if (!isObject(parameter)) {
      return undefined;
    }
    const flags = [String(parameter.in), parameter.required === true ? 'required' : 'optional'].join(', ');
    const description = asString(parameter.description);
    return `- ${String(parameter.name)} (${flags}): ${renderSchema(parameter.schema, doc, 1)}${description !== undefined ? ` — ${shorten(description)}` : ''}`;
  });
  const present = lines.filter((line) => line !== undefined);
  return present.length > 0 ? `Parameters:\n${present.join('\n')}` : undefined;
}

function renderContent(content: unknown, doc: JsonObject): string {
  if (!isObject(content)) {
    return '';
  }
  return Object.entries(content)
    .map(([mediaType, media]) => `${mediaType}: ${isObject(media) ? renderSchema(media.schema, doc) : 'any'}`)
    .join('\n');
}

function renderRequestBody(raw: unknown, doc: JsonObject): string | undefined {
  const body = deref(raw, doc);
  if (!isObject(body)) {
    return undefined;
  }
  const description = asString(body.description);
  const head = `Request body${body.required === true ? ' (required)' : ''}${description !== undefined ? `: ${shorten(description)}` : ''}`;
  const content = renderContent(body.content, doc);
  return content === '' ? head : `${head}\n${content}`;
}

function renderResponses(responses: unknown, doc: JsonObject): string[] {
  if (!isObject(responses)) {
    return [];
  }
  return Object.entries(responses).map(([status, raw]) => {
    const response = deref(raw, doc);
    const description = isObject(response) ? asString(response.description) : undefined;
    const content = isObject(response) ? renderContent(response.content, doc) : '';
    return `Response ${status}${description !== undefined ? `: ${shorten(description)}` : ''}${content !== '' ? `\n${content}` : ''}`;
  });
}

function renderSecurity(security: unknown, doc: JsonObject): string | undefined {
  if (!Array.isArray(security) || security.length === 0) {
    return undefined;
  }
  const schemes = isObject(doc.components) && isObject(doc.components.securitySchemes) ? doc.components.securitySchemes : {};
  const names = security.flatMap((requirement) => (isObject(requirement) ? Object.keys(requirement) : []));
  const described = names.map((name) => {
    const scheme = schemes[name];
    if (!isObject(scheme)) {
      return name;
    }
    return scheme.type === 'apiKey' ? `${name} (API key in ${String(scheme.in)} "${String(scheme.name)}")` : `${name} (${String(scheme.type)})`;
  });
  return described.length > 0 ? `Authentication: ${described.join(' or ')}` : undefined;
}

function operationUnits(method: string, path: string, operation: JsonObject, pathItem: JsonObject, doc: JsonObject): ChunkUnit[] {
  const summary = asString(operation.summary);
  const description = asString(operation.description);
  const intro = [
    `${method.toUpperCase()} ${path}${typeof operation.operationId === 'string' ? ` (operationId: ${operation.operationId})` : ''}`,
    ...(summary !== undefined ? [`Summary: ${summary}`] : []),
    ...(description !== undefined ? [`Description: ${description}`] : []),
    ...(Array.isArray(operation.tags) && operation.tags.length > 0 ? [`Tags: ${operation.tags.join(', ')}`] : []),
  ].join('\n');

  const parameters: unknown[] = [
    ...(Array.isArray(pathItem.parameters) ? (pathItem.parameters as unknown[]) : []),
    ...(Array.isArray(operation.parameters) ? (operation.parameters as unknown[]) : []),
  ];
  const parts = [
    intro,
    renderSecurity(operation.security ?? doc.security, doc),
    renderParameters(parameters, doc),
    renderRequestBody(operation.requestBody, doc),
    ...renderResponses(operation.responses, doc),
  ];
  return parts.filter((part): part is string => part !== undefined && part !== '').map((text) => ({ text, isCode: false }));
}

function overviewUnits(spec: CorpusOpenApiSpec): ChunkUnit[] {
  const doc = spec.spec;
  const info = isObject(doc.info) ? doc.info : {};
  const description = asString(info.description);
  const servers = Array.isArray(doc.servers) ? doc.servers.map((server) => (isObject(server) ? String(server.url) : '')).filter(Boolean) : [];
  const operations = Object.entries(isObject(doc.paths) ? doc.paths : {}).flatMap(([path, item]) =>
    HTTP_METHODS.filter((method) => isObject(item) && isObject(item[method])).map((method) => `${method.toUpperCase()} ${path}`)
  );
  const parts = [
    `OpenAPI specification "${spec.title}"${typeof info.version === 'string' ? ` version ${info.version}` : ''}. Spec file: ${spec.specFile}`,
    description,
    servers.length > 0 ? `Servers: ${servers.join(', ')}` : undefined,
    renderSecurity(doc.security, doc),
    operations.length > 0 ? `Operations:\n${operations.map((operation) => `- ${operation}`).join('\n')}` : undefined,
  ];
  return parts.filter((part): part is string => part !== undefined).map((text) => ({ text, isCode: false }));
}

/** One group per spec overview and one per operation, all cited at the spec's API reference page. */
function chunkOpenApiSpec(spec: CorpusOpenApiSpec): ChunkGroup[] {
  const doc = spec.spec;
  const title = `${spec.title} (OpenAPI)`;
  const base = { path: spec.path, title, kind: 'openapi' as const };
  const groups: ChunkGroup[] = [{ ...base, header: title, units: overviewUnits(spec) }];

  for (const [path, rawItem] of Object.entries(isObject(doc.paths) ? doc.paths : {})) {
    const pathItem = deref(rawItem, doc);
    if (!isObject(pathItem)) {
      continue;
    }
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!isObject(operation)) {
        continue;
      }
      const section = `${method.toUpperCase()} ${path}`;
      groups.push({ ...base, section, header: `${title} > ${section}`, units: operationUnits(method, path, operation, pathItem, doc) });
    }
  }
  return groups;
}

export { renderSchema, chunkOpenApiSpec };
