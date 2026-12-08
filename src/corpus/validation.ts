import { Ajv, type ErrorObject } from 'ajv';
import { SUPPORTED_SCHEMA_VERSION, type AzimuthCorpus } from './types';

class CorpusValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CorpusValidationError';
  }
}

const stringArray = { type: 'array', items: { type: 'string' } } as const;
const absolutePath = { type: 'string', pattern: '^/' } as const;

/** Contract v1 (`types.ts`) as JSON Schema. Unknown properties are allowed. */
const corpusSchema = {
  type: 'object',
  required: ['schemaVersion', 'version', 'pages', 'openapi'],
  properties: {
    schemaVersion: { const: SUPPORTED_SCHEMA_VERSION },
    version: { type: 'string', minLength: 1 },
    pages: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'title', 'sections'],
        properties: {
          path: absolutePath,
          title: { type: 'string' },
          description: { type: 'string' },
          sections: {
            type: 'array',
            items: {
              type: 'object',
              required: ['headingPath', 'blocks'],
              properties: {
                headingPath: stringArray,
                anchor: { type: 'string' },
                // may be empty (heading-only sections), see types.ts
                blocks: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['type'],
                    discriminator: { propertyName: 'type' },
                    oneOf: [
                      { type: 'object', required: ['text'], properties: { type: { const: 'text' }, text: { type: 'string' }, tabs: stringArray } },
                      {
                        type: 'object',
                        required: ['code', 'language'],
                        properties: {
                          type: { const: 'code' },
                          code: { type: 'string' },
                          language: { type: ['string', 'null'] },
                          title: { type: 'string' },
                          tabs: stringArray,
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
    openapi: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'title', 'path', 'specFile', 'spec'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          path: absolutePath,
          specFile: { type: 'string' },
          spec: { type: 'object' },
        },
      },
    },
  },
} as const;

const validate = new Ajv({ discriminator: true }).compile(corpusSchema);

// a page or spec, then optionally a section and a block of it
const LOCATION = /^\/(pages|openapi)\/(\d+)(?:\/sections\/(\d+))?(?:\/blocks\/(\d+))?(?=\/|$)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Ajv's JSON pointer `/pages/3/sections/2/blocks/0/language` as `page /docs/x section 2 block 0: language must be string or null`. */
function describe(error: ErrorObject, corpus: unknown): string {
  let where = 'the corpus';
  let rest = error.instancePath;
  const match = LOCATION.exec(rest);
  if (match !== null) {
    const [location, list = '', index = '', section, block] = match;
    const items = isRecord(corpus) ? corpus[list] : undefined;
    const item: unknown = Array.isArray(items) ? items[Number(index)] : undefined;
    // pages and specs are named the way an operator finds them in the portal, not by their index
    const key = list === 'pages' ? 'path' : 'id';
    const name = isRecord(item) && typeof item[key] === 'string' ? item[key] : `#${index}`;
    where = `${list === 'pages' ? 'page' : 'openapi spec'} ${name}`;
    where += section === undefined ? '' : ` section ${section}`;
    where += block === undefined ? '' : ` block ${block}`;
    rest = rest.slice(location.length);
  }
  const field = rest
    .slice(1)
    .replace(/\/(\d+)/g, '[$1]')
    .replaceAll('/', '.');

  if (error.keyword === 'discriminator') {
    return `${where}: unknown block type ${JSON.stringify((error.params as { tagValue: unknown }).tagValue)}`;
  }
  const problem =
    error.keyword === 'type' ? `must be ${[(error.params as { type: unknown }).type].flat().join(' or ')}` : (error.message ?? error.keyword);
  return field === '' ? `${where} ${problem}` : `${where}: ${field} ${problem}`;
}

/**
 * Checks that a parsed `azimuth-corpus.json` follows contract v1. An unknown `schemaVersion` is rejected loudly, so a contract change
 * on the portal side never gets ingested half-understood.
 * @throws CorpusValidationError naming the first problem
 */
function validateCorpus(value: unknown): AzimuthCorpus {
  // before the schema: another contract version likely breaks other fields too, and the version is the actionable message
  if (isRecord(value) && value.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    throw new CorpusValidationError(
      `unsupported corpus schemaVersion ${JSON.stringify(value.schemaVersion)}, this engine reads schemaVersion ${SUPPORTED_SCHEMA_VERSION}`
    );
  }
  if (!validate(value)) {
    const [first] = validate.errors ?? [];
    throw new CorpusValidationError(first === undefined ? 'the corpus is invalid' : describe(first, value));
  }
  return value as unknown as AzimuthCorpus;
}

export { CorpusValidationError, validateCorpus };
