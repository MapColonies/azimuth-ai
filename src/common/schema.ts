import { typeSymbol } from '@map-colonies/schemas/build/schemas/symbol';
import type { commonBoilerplateV3Type } from '@map-colonies/schemas';
import type { FromSchema } from 'json-schema-to-ts';

/**
 * Locally defined config schema of azimuth-ai.
 *
 * It extends the shared boilerplate schema (`common/boilerplate/v3`, referenced by URL and resolved by @map-colonies/config from the
 * installed @map-colonies/schemas package) with the service specific `services` section. Every value can be overridden by an environment
 * variable through the `x-env-value` keyword.
 *
 * Its long-term home is the @map-colonies/schemas package, so the config server can validate it too. Until then it only works with
 * `CONFIG_OFFLINE_MODE=true`, see the README.
 */
const servicesSchema = {
  type: 'object',
  default: {},
  description: 'azimuth-ai service configuration',
  properties: {
    db: {
      type: 'object',
      default: {},
      description: 'Postgres (with the pgvector extension) the engine stores the corpus in',
      properties: {
        host: { type: 'string', default: 'localhost', description: 'The host of the database', 'x-env-value': 'DB_HOST' },
        port: { type: 'integer', minimum: 1, maximum: 65535, default: 5432, description: 'The port of the database', 'x-env-value': 'DB_PORT' },
        database: { type: 'string', default: 'azimuth', maxLength: 63, description: 'The database name', 'x-env-value': 'DB_NAME' },
        user: { type: 'string', default: 'azimuth', maxLength: 63, description: 'The database user', 'x-env-value': 'DB_USER' },
        password: {
          type: 'string',
          description: 'The database password. Must come from a secret, there is no default',
          'x-env-value': 'DB_PASSWORD',
        },
        schema: {
          type: 'string',
          default: 'public',
          pattern: '^[a-z_][a-z0-9_]*$',
          maxLength: 63,
          description: 'The schema the engine tables live in. The vector extension is resolved from the public schema',
          'x-env-value': 'DB_SCHEMA',
        },
        ssl: {
          type: 'object',
          default: {},
          description: 'TLS settings of the database connection',
          properties: {
            enabled: { type: 'boolean', default: false, description: 'Connect using TLS', 'x-env-value': 'DB_SSL_ENABLED' },
            rejectUnauthorized: {
              type: 'boolean',
              default: true,
              description: 'Verify the server certificate when TLS is enabled',
              'x-env-value': 'DB_SSL_REJECT_UNAUTHORIZED',
            },
            caPath: { type: 'string', description: 'Path of a CA file to trust when TLS is enabled', 'x-env-value': 'DB_SSL_CA_PATH' },
          },
          required: ['enabled', 'rejectUnauthorized'],
          unevaluatedProperties: false,
        },
        migrationsPath: {
          type: 'string',
          default: './migrations',
          description: 'The directory of the SQL migrations, relative to the working directory',
          'x-env-value': 'DB_MIGRATIONS_PATH',
        },
        runMigrations: {
          type: 'boolean',
          default: true,
          description: 'Apply pending SQL migrations at startup',
          'x-env-value': 'DB_RUN_MIGRATIONS',
        },
        connectionTimeoutMs: {
          type: 'integer',
          minimum: 100,
          default: 5000,
          description: 'How long to wait for a connection, so health checks fail fast when the database is down',
          'x-env-value': 'DB_CONNECTION_TIMEOUT_MS',
        },
        maxConnections: {
          type: 'integer',
          minimum: 1,
          default: 10,
          description: 'The size of the connection pool',
          'x-env-value': 'DB_MAX_CONNECTIONS',
        },
      },
      required: [
        'host',
        'port',
        'database',
        'user',
        'password',
        'schema',
        'ssl',
        'migrationsPath',
        'runMigrations',
        'connectionTimeoutMs',
        'maxConnections',
      ],
      unevaluatedProperties: false,
    },
    corpus: {
      type: 'object',
      default: {},
      description: 'Where and how often the engine ingests azimuth-corpus.json, and how it chunks it',
      properties: {
        url: { type: 'string', description: 'http(s):// or file:// URL of azimuth-corpus.json', 'x-env-value': 'CORPUS_URL' },
        pollIntervalMs: {
          type: 'integer',
          minimum: 1000,
          default: 600000,
          description: 'How often to check the published corpus for a new version. The corpus is only re-ingested when its version changes',
          'x-env-value': 'CORPUS_POLL_INTERVAL_MS',
        },
        fetchTimeoutMs: {
          type: 'integer',
          minimum: 100,
          default: 30000,
          description: 'Timeout of fetching the corpus over http(s)',
          'x-env-value': 'CORPUS_FETCH_TIMEOUT_MS',
        },
        chunkMaxTokens: {
          type: 'integer',
          minimum: 64,
          maximum: 512,
          default: 480,
          description: 'Maximum size of a chunk in tokens of the embedding model, context header included. bge-small-en-v1.5 reads at most 512',
          'x-env-value': 'CORPUS_CHUNK_MAX_TOKENS',
        },
        chunkOverlapTokens: {
          type: 'integer',
          minimum: 0,
          default: 64,
          description: 'How many tokens of the end of a chunk are repeated at the start of the next chunk of the same section',
          'x-env-value': 'CORPUS_CHUNK_OVERLAP_TOKENS',
        },
        embedBatchSize: {
          type: 'integer',
          minimum: 1,
          default: 16,
          description: 'How many chunks are embedded per model call',
          'x-env-value': 'CORPUS_EMBED_BATCH_SIZE',
        },
      },
      required: ['pollIntervalMs', 'fetchTimeoutMs', 'chunkMaxTokens', 'chunkOverlapTokens', 'embedBatchSize'],
      unevaluatedProperties: false,
    },
    portal: {
      type: 'object',
      default: {},
      description: 'The developer portal the cited sources link to',
      properties: {
        url: {
          type: 'string',
          default: 'https://mapcolonies.github.io/developer-portal',
          description: 'Absolute base URL of the portal (with its baseUrl, without a trailing slash), source links are this URL + the page path',
          'x-env-value': 'PORTAL_URL',
        },
      },
      required: ['url'],
      unevaluatedProperties: false,
    },
    llm: {
      type: 'object',
      default: {},
      description: 'OpenAI compatible LLM endpoint',
      properties: {
        baseUrl: {
          type: 'string',
          description: 'Base URL of the OpenAI compatible API, e.g. https://openrouter.ai/api/v1',
          'x-env-value': 'LLM_BASE_URL',
        },
        apiKey: {
          type: 'string',
          description: 'API key of the LLM provider. Must come from a secret, never from a committed file',
          'x-env-value': 'LLM_API_KEY',
        },
        model: { type: 'string', description: 'The primary model', 'x-env-value': 'LLM_MODEL' },
        fallbackModels: {
          type: 'array',
          default: [],
          items: { type: 'string' },
          description: 'Models tried in order when the previous one fails with 429, 5xx or a timeout before its first token',
          'x-env-value': 'LLM_FALLBACK_MODELS',
          'x-env-format': 'json',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          default: 60000,
          description: 'Timeout of a single LLM request, from sending it to its last token',
          'x-env-value': 'LLM_TIMEOUT_MS',
        },
        maxTokens: {
          type: 'integer',
          minimum: 1,
          default: 1024,
          description: 'Maximum number of tokens of an answer',
          'x-env-value': 'LLM_MAX_TOKENS',
        },
        temperature: { type: 'number', minimum: 0, maximum: 2, default: 0.2, description: 'Sampling temperature', 'x-env-value': 'LLM_TEMPERATURE' },
      },
      required: ['fallbackModels', 'timeoutMs', 'maxTokens', 'temperature'],
      unevaluatedProperties: false,
    },
    embeddings: {
      type: 'object',
      default: {},
      description: 'Local embedding model (@huggingface/transformers)',
      properties: {
        model: { type: 'string', default: 'Xenova/bge-small-en-v1.5', description: 'The embedding model id', 'x-env-value': 'EMBEDDINGS_MODEL' },
        dimensions: {
          type: 'integer',
          minimum: 1,
          default: 384,
          description: 'The number of dimensions the model produces, checked against its output',
          'x-env-value': 'EMBEDDINGS_DIMENSIONS',
        },
        dtype: {
          type: 'string',
          enum: ['fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4', 'bnb4', 'q4f16'],
          default: 'fp32',
          description: 'The weights variant to load',
          'x-env-value': 'EMBEDDINGS_DTYPE',
        },
        cacheDir: {
          type: 'string',
          description: 'Directory the model files are read from (and downloaded to). Defaults to the cache of @huggingface/transformers',
          'x-env-value': 'EMBEDDINGS_CACHE_DIR',
        },
        allowRemoteModels: {
          type: 'boolean',
          default: true,
          description: 'Download the model from the HuggingFace hub when it is not in cacheDir. The image sets it to false',
          'x-env-value': 'EMBEDDINGS_ALLOW_REMOTE_MODELS',
        },
        queryInstruction: {
          type: 'string',
          default: 'Represent this sentence for searching relevant passages: ',
          description: 'Prefix of search queries (never of passages), the retrieval instruction of the BGE models',
          'x-env-value': 'EMBEDDINGS_QUERY_INSTRUCTION',
        },
      },
      required: ['model', 'dimensions', 'dtype', 'allowRemoteModels', 'queryInstruction'],
      unevaluatedProperties: false,
    },
    retrieval: {
      type: 'object',
      default: {},
      description: 'Hybrid search: vector and full text candidates merged by reciprocal rank fusion',
      properties: {
        candidates: {
          type: 'integer',
          minimum: 1,
          default: 30,
          description: 'How many chunks each of the vector and the full text search contributes before fusion',
          'x-env-value': 'RETRIEVAL_CANDIDATES',
        },
        topK: {
          type: 'integer',
          minimum: 1,
          default: 8,
          description: 'How many fused chunks are offered to the LLM (grouped into sources)',
          'x-env-value': 'RETRIEVAL_TOP_K',
        },
        rrfK: { type: 'integer', minimum: 1, default: 60, description: 'The k constant of reciprocal rank fusion', 'x-env-value': 'RETRIEVAL_RRF_K' },
        relevanceFloor: {
          type: 'number',
          minimum: -1,
          maximum: 1,
          default: 0.65,
          description:
            'Minimum cosine similarity between the question and its best chunk. Below it the answer is not_covered without calling the LLM',
          'x-env-value': 'RETRIEVAL_RELEVANCE_FLOOR',
        },
        pathWeights: {
          type: 'array',
          default: [],
          description: 'Score multipliers by page path prefix (the longest matching prefix wins), e.g. to rank third party reference pages lower',
          items: {
            type: 'object',
            properties: {
              prefix: { type: 'string', description: 'Page path prefix, e.g. /docs/MapColonies/openstreetmap/osm-carto' },
              weight: { type: 'number', minimum: 0, description: 'Multiplier of the fused score' },
            },
            required: ['prefix', 'weight'],
            additionalProperties: false,
          },
          'x-env-value': 'RETRIEVAL_PATH_WEIGHTS',
          'x-env-format': 'json',
        },
      },
      required: ['candidates', 'topK', 'rrfK', 'relevanceFloor', 'pathWeights'],
      unevaluatedProperties: false,
    },
    workedExamples: {
      type: 'object',
      default: {},
      description:
        'Reviewed Worked examples (a support question with its verified fix, cited through the portal page it links to), embedded next to the Corpus',
      properties: {
        url: {
          type: 'string',
          description:
            'http(s):// or file:// URL of the Worked examples file (JSONL, see the README). Without it there are no Worked examples. A file:// path must be outside every git work tree: the examples are real support questions',
          'x-env-value': 'WORKED_EXAMPLES_URL',
        },
        fetchTimeoutMs: {
          type: 'integer',
          minimum: 100,
          default: 30000,
          description: 'Timeout of fetching the Worked examples over http(s)',
          'x-env-value': 'WORKED_EXAMPLES_FETCH_TIMEOUT_MS',
        },
        seedSetSimilarityThreshold: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          default: 0.8,
          description:
            'When AZIMUTH_SEED_SET is set, a Worked example whose question has at least this cosine similarity (embedding model) to a Seed set question is rejected as overlapping it, besides the rejection of a normalized text match',
          'x-env-value': 'WORKED_EXAMPLES_SEED_SIMILARITY_THRESHOLD',
        },
      },
      required: ['fetchTimeoutMs', 'seedSetSimilarityThreshold'],
      unevaluatedProperties: false,
    },
    outputGuard: {
      type: 'object',
      default: {},
      description: 'What the answer may link to and which hosts never reach the user (the answer text, the history and the grading log)',
      properties: {
        allowedHosts: {
          type: 'array',
          default: ['www.opengis.net', 'schemas.opengis.net'],
          items: { type: 'string', pattern: '^(?:\\*\\.)?[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*$' },
          description:
            'Hosts an answer may link to besides the portal, the hosts of the passages of the answer and the hosts of the question (exact, or *.example.org for every host under it). A link to any other host keeps its text and loses its URL',
          'x-env-value': 'OUTPUT_GUARD_ALLOWED_HOSTS',
          'x-env-format': 'json',
        },
        internalHostPatterns: {
          type: 'array',
          default: [
            '*.internal',
            '*.local',
            '*.svc',
            '*.cluster.local',
            'localhost',
            '10.0.0.0/8',
            '172.16.0.0/12',
            '192.168.0.0/16',
            '127.0.0.0/8',
            '169.254.0.0/16',
          ],
          items: { type: 'string', pattern: '^(?:\\*\\.)?[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*$|^\\d{1,3}(?:\\.\\d{1,3}){3}/\\d{1,2}$' },
          description:
            'Internal hosts: masked as <HOST> everywhere in an answer (code included, whatever the passages say), and a Worked example that names one is rejected. *.name (every host under it), an exact name, or an IPv4 CIDR',
          'x-env-value': 'OUTPUT_GUARD_INTERNAL_HOST_PATTERNS',
          'x-env-format': 'json',
        },
      },
      required: ['allowedHosts', 'internalHostPatterns'],
      unevaluatedProperties: false,
    },
    llmCache: {
      type: 'object',
      default: {},
      description: 'Development only: an on-disk cache of LLM responses, so prompt and retrieval work does not burn the free quota',
      properties: {
        enabled: {
          type: 'boolean',
          default: false,
          description:
            'Cache LLM responses by model, prompt version, Corpus version and the retrieved passages. On in development; off by default, in production (it is never used there) and in scored eval runs',
          'x-env-value': 'LLM_CACHE_ENABLED',
        },
        dir: {
          type: 'string',
          description: 'Directory of the cache files, outside the repository. Defaults to ~/.cache/azimuth-ai/llm-cache',
          'x-env-value': 'LLM_CACHE_DIR',
        },
      },
      required: ['enabled'],
      unevaluatedProperties: false,
    },
    chat: {
      type: 'object',
      default: {},
      description: 'The widget chat endpoint (POST /v1/chat)',
      properties: {
        heartbeatMs: {
          type: 'integer',
          minimum: 100,
          default: 15000,
          description: 'Interval of the SSE `: ping` comments that keep proxies from closing idle streams',
          'x-env-value': 'CHAT_HEARTBEAT_MS',
        },
      },
      required: ['heartbeatMs'],
      unevaluatedProperties: false,
    },
    cors: {
      type: 'object',
      default: {},
      description: 'CORS settings of the chat endpoint',
      properties: {
        allowedOrigins: {
          type: 'array',
          default: ['https://mapcolonies.github.io'],
          items: { type: 'string' },
          description: 'Origins allowed to call the chat endpoint, for example the portal origin',
          'x-env-value': 'CORS_ALLOWED_ORIGINS',
          'x-env-format': 'json',
        },
      },
      required: ['allowedOrigins'],
      unevaluatedProperties: false,
    },
    qaLog: {
      type: 'object',
      default: {},
      description: 'The grading log of finished questions and answers (credentials removed), kept for a limited time',
      properties: {
        retentionDays: {
          type: 'number',
          exclusiveMinimum: 0,
          default: 30,
          description: 'Rows older than this many days are deleted by the periodic purge',
          'x-env-value': 'QA_LOG_RETENTION_DAYS',
        },
        purgeIntervalMs: {
          type: 'integer',
          minimum: 1000,
          default: 3600000,
          description: 'How often the purge of expired rows runs (once at startup too)',
          'x-env-value': 'QA_LOG_PURGE_INTERVAL_MS',
        },
      },
      required: ['retentionDays', 'purgeIntervalMs'],
      unevaluatedProperties: false,
    },
    conversations: {
      type: 'object',
      default: {},
      description: 'Conversations for follow-up questions (redacted text only, in Postgres)',
      properties: {
        ttlHours: {
          type: 'number',
          exclusiveMinimum: 0,
          default: 24,
          description: 'A conversation expires this many hours after its last activity (an unknown or expired id is a 404)',
          'x-env-value': 'CONVERSATION_TTL_HOURS',
        },
        historyTurns: {
          type: 'integer',
          minimum: 1,
          default: 3,
          description: 'How many of the latest turns (a question and its answer) of the conversation the LLM gets besides the new message',
          'x-env-value': 'CONVERSATION_HISTORY_TURNS',
        },
        purgeIntervalMs: {
          type: 'integer',
          minimum: 1000,
          default: 3600000,
          description: 'How often the purge of expired conversations runs (once at startup too)',
          'x-env-value': 'CONVERSATION_PURGE_INTERVAL_MS',
        },
      },
      required: ['ttlHours', 'historyTurns', 'purgeIntervalMs'],
      unevaluatedProperties: false,
    },
    handoff: {
      type: 'object',
      default: {},
      description:
        'Who a user is sent to when the docs cannot help: real credentials, endpoints or access, account or permission problems, suspected outages',
      properties: {
        contactName: {
          type: 'string',
          minLength: 1,
          default: 'the MapColonies support contact (not configured yet)',
          description:
            'Name of the contact the hand-off message points to. The default is a placeholder: the real contact is still to be named (spec section 11)',
          'x-env-value': 'HANDOFF_CONTACT_NAME',
        },
        contactUrl: {
          type: 'string',
          minLength: 1,
          description: 'Optional URL of the contact (a form, a page or a mailto: link), shown after the name',
          'x-env-value': 'HANDOFF_CONTACT_URL',
        },
        channel: {
          type: 'string',
          minLength: 1,
          description: 'Optional channel to reach the contact in, for example a chat channel name',
          'x-env-value': 'HANDOFF_CHANNEL',
        },
      },
      required: ['contactName'],
      unevaluatedProperties: false,
    },
    limits: {
      type: 'object',
      default: {},
      description: 'Abuse limits of the anonymous chat endpoint and the daily LLM token budget',
      properties: {
        trustedProxyHops: {
          type: 'integer',
          minimum: 0,
          default: 1,
          description:
            'How many proxies in front of the engine add their peer to X-Forwarded-For (1: the OpenShift router), set as the Express `trust proxy` hop count, so it decides req.ip app-wide. The client IP is the entry that many places from the right; the left-most entries are client controlled and never used. 0 ignores X-Forwarded-For and uses the socket address',
          'x-env-value': 'LIMITS_TRUSTED_PROXY_HOPS',
        },
        ipRateLimit: {
          type: 'object',
          default: {},
          description: 'Per client IP rate limit of POST /v1/chat (fixed window, kept in memory: it is per replica)',
          properties: {
            windowMs: {
              type: 'integer',
              minimum: 1000,
              default: 60000,
              description: 'Length of the counting window',
              'x-env-value': 'LIMITS_IP_WINDOW_MS',
            },
            maxRequests: {
              type: 'integer',
              minimum: 1,
              default: 10,
              description: 'Requests one client IP may send per window',
              'x-env-value': 'LIMITS_IP_MAX_REQUESTS',
            },
          },
          required: ['windowMs', 'maxRequests'],
          unevaluatedProperties: false,
        },
        maxQuestionChars: {
          type: 'integer',
          minimum: 1,
          default: 4000,
          description: 'Longest accepted question, in characters (UTF-16 code units). Longer ones get 413 question_too_long',
          'x-env-value': 'LIMITS_MAX_QUESTION_CHARS',
        },
        maxConcurrentRequests: {
          type: 'integer',
          minimum: 1,
          default: 8,
          description: 'How many questions this process answers at the same time; more get 429 rate_limited',
          'x-env-value': 'LIMITS_MAX_CONCURRENT_REQUESTS',
        },
        concurrencyRetryAfterSeconds: {
          type: 'integer',
          minimum: 1,
          default: 5,
          description: 'The Retry-After of a 429 caused by the concurrency limit',
          'x-env-value': 'LIMITS_CONCURRENCY_RETRY_AFTER_SECONDS',
        },
        dailyTokenBudget: {
          type: 'integer',
          minimum: 1,
          default: 200000,
          description:
            'Prompt plus completion tokens of all LLM calls (answers and rewrites, every adapter, every replica) per UTC day. Once it is used up new questions get 429 budget_exhausted until the next UTC midnight; an answer already streaming is finished',
          'x-env-value': 'LIMITS_DAILY_TOKEN_BUDGET',
        },
        dailyRequestCap: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description:
            'LLM calls (every adapter, every replica) per UTC day, for a provider that limits requests a day; 0 means no cap. Once reached, new questions get 429 budget_exhausted until the next UTC midnight',
          'x-env-value': 'LIMITS_DAILY_REQUEST_CAP',
        },
      },
      required: [
        'trustedProxyHops',
        'ipRateLimit',
        'maxQuestionChars',
        'maxConcurrentRequests',
        'concurrencyRetryAfterSeconds',
        'dailyTokenBudget',
        'dailyRequestCap',
      ],
      unevaluatedProperties: false,
    },
    a2a: {
      type: 'object',
      default: {},
      description:
        'The A2A endpoint for an Orchestrator (ADR-0002): the Agent Card at /.well-known/agent-card.json and JSON-RPC at /a2a, A2A 1.0 with 0.3 compatibility',
      properties: {
        enabled: {
          type: 'boolean',
          default: false,
          description: 'Serve the Agent Card and the A2A JSON-RPC endpoint. Off by default: the Orchestrator integration is post-MVP',
          'x-env-value': 'A2A_ENABLED',
        },
        publicUrl: {
          type: 'string',
          minLength: 1,
          default: 'http://localhost:8080/a2a',
          description: 'The public URL of the JSON-RPC endpoint (the engine Route + /a2a), advertised in the Agent Card',
          'x-env-value': 'A2A_PUBLIC_URL',
        },
        apiKeyHeader: {
          type: 'string',
          pattern: '^[A-Za-z0-9-]+$',
          default: 'x-api-key',
          description: 'The request header that carries the API key of the Orchestrator',
          'x-env-value': 'A2A_API_KEY_HEADER',
        },
        apiKeys: {
          type: 'array',
          default: [],
          items: { type: 'string', minLength: 16 },
          description:
            'The accepted API keys (more than one allows a rotation), at least 16 characters each. Must come from a Secret, as a JSON array. Without any key every call is refused with 401',
          'x-env-value': 'A2A_API_KEYS',
          'x-env-format': 'json',
        },
        taskTtlMinutes: {
          type: 'number',
          exclusiveMinimum: 0,
          default: 60,
          description: 'How long a task stays readable with GetTask (tasks/get) after its last update. Tasks are kept in memory, per replica',
          'x-env-value': 'A2A_TASK_TTL_MINUTES',
        },
        maxTasks: {
          type: 'integer',
          minimum: 1,
          default: 1000,
          description: 'The most tasks kept in memory; the least recently updated ones are dropped first',
          'x-env-value': 'A2A_MAX_TASKS',
        },
      },
      required: ['enabled', 'publicUrl', 'apiKeyHeader', 'apiKeys', 'taskTtlMinutes', 'maxTasks'],
      unevaluatedProperties: false,
    },
  },
  required: [
    'db',
    'corpus',
    'portal',
    'llm',
    'embeddings',
    'retrieval',
    'workedExamples',
    'outputGuard',
    'chat',
    'cors',
    'qaLog',
    'conversations',
    'handoff',
    'limits',
    'a2a',
  ],
  unevaluatedProperties: false,
} as const;

type AzimuthAiServices = FromSchema<typeof servicesSchema>;

/** The type of the validated config: the boilerplate config plus the `services` section. */
type AzimuthAiConfigType = commonBoilerplateV3Type & { services: AzimuthAiServices };

const azimuthAiSchema = {
  $id: 'https://mapcolonies.com/azimuth-ai/v1',
  title: 'azimuthAiV1',
  description: 'azimuth-ai configuration',
  type: 'object',
  allOf: [
    { $ref: 'https://mapcolonies.com/common/boilerplate/v3' },
    { type: 'object', required: ['services'], properties: { services: servicesSchema } },
  ],
  [typeSymbol]: '' as unknown as AzimuthAiConfigType,
} as const;

export { azimuthAiSchema };
export type { AzimuthAiConfigType, AzimuthAiServices };
