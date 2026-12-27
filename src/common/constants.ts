import { readPackageJsonSync } from '@map-colonies/read-pkg';

export const SERVICE_NAME = readPackageJsonSync().name ?? 'unknown_service';
export const DEFAULT_SERVER_PORT = 80;

export const IGNORED_OUTGOING_TRACE_ROUTES = [/^.*\/v1\/metrics.*$/];
export const IGNORED_INCOMING_TRACE_ROUTES = [/^.*\/docs.*$/];

/* eslint-disable @typescript-eslint/naming-convention */
export const SERVICES = {
  LOGGER: Symbol('Logger'),
  CONFIG: Symbol('Config'),
  TRACER: Symbol('Tracer'),
  METRICS: Symbol('METRICS'),
  PG_POOL: Symbol('PgPool'),
  APP_METRICS: Symbol('AppMetrics'),
  EMBEDDER: Symbol('Embedder'),
  CORPUS_FETCHER: Symbol('CorpusFetcher'),
  WORKED_EXAMPLES_SOURCE: Symbol('WorkedExamplesSource'),
  SEED_SET_SOURCE: Symbol('SeedSetSource'),
  VECTOR_INDEX: Symbol('VectorIndex'),
  KEYWORD_INDEX: Symbol('KeywordIndex'),
  CHAT_MODEL: Symbol('ChatModel'),
  INPUT_SANITIZER: Symbol('InputSanitizer'),
} satisfies Record<string, symbol>;
/* eslint-enable @typescript-eslint/naming-convention */
