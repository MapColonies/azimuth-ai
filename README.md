# azimuth-ai

The engine behind **MapColonies AzimuthAI**, the documentation chatbot of the [MapColonies developer portal](https://github.com/MapColonies/developer-portal).

The portal publishes its documentation as a corpus (`azimuth-corpus.json`). The engine ingests that corpus into Postgres (pgvector for embeddings, full text search for keywords), answers questions with hybrid retrieval plus an LLM, and streams cited answers to the portal widget over SSE (`POST /v1/chat`).

> [!NOTE]
> This repository has the tracer bullet: corpus ingestion, hybrid retrieval, the OpenAI compatible LLM client and the `POST /v1/chat` SSE endpoint with server side citations, on top of the service skeleton, plus credential removal, refusals and hand-offs, follow-ups and Hebrew questions, the request check, limits and the daily budget and the eval harness.

It was created from [ts-server-boilerplate](https://github.com/MapColonies/ts-server-boilerplate) (Node 24, Express, tsyringe, `@map-colonies/*` config, logger, tracing and metrics, vitest).

## Local development

Prerequisites: Node 24 (`nvm use`), Docker with the compose plugin.

```bash
npm install
docker compose up -d --wait   # Postgres 15 + pgvector on localhost:54329
npm run fake-llm              # deterministic OpenAI compatible LLM on http://localhost:8090 (another terminal)
CORPUS_URL=file://$HOME/Repos/developer-portal/build/azimuth-corpus.json npm run start:dev   # builds, migrates, listens on :8080
curl localhost:8080/health    # corpus.version is set once the first ingestion is done (about a minute)
curl -N localhost:8080/v1/chat -H 'Content-Type: application/json' -d '{"message":"How do I find the bounding box of a raster layer?"}'
docker compose down           # stops Postgres and keeps the data; `down -v` deletes it, and the init script runs again on the next start
```

`CORPUS_URL` takes `file://` or `http(s)://` (e.g. `http://localhost:3000/developer-portal/azimuth-corpus.json` while the portal dev server runs). The first start downloads the embedding model (~130 MB) from the HuggingFace hub into the cache of `@huggingface/transformers`; `npm run model:download -- --cache-dir ./models` and `EMBEDDINGS_CACHE_DIR=$PWD/models` pre-download it instead. `config/development.json` points the LLM at the fake LLM.

`npm run start:dev` runs with `CONFIG_OFFLINE_MODE=true` (see [Configuration](#configuration)) and the `development` config (`config/development.json`) that points at the compose database. Stop the database with `npm run db:down` (data is kept in a volume; `docker compose down -v` wipes it).

| What | Where |
|---|---|
| engine | `localhost:8080` (API docs at `/docs/api`) |
| Postgres + pgvector | `localhost:54329` |
| fake LLM (`npm run fake-llm`) | `localhost:8090` (base URL `http://localhost:8090/v1`) |

### The compose database

`docker-compose.yml` runs `pgvector/pgvector:pg15`. Its init script (`docker/postgres-init/01-azimuth.sh`) mirrors the dev cluster layout: a non-superuser role `azimuth` (password `azimuth`) that owns three databases:

| Database | Vector extension | Used by |
|---|---|---|
| `azimuth` | installed | `npm run start:dev` |
| `azimuth_test` | installed | integration tests |
| `azimuth_noext` | **not** installed | tests and demos of the "available but not installed" state |

Postgres listens on 54329 inside the container as well (`PGPORT`), not on 5432: some corporate workstations drop host-to-container traffic on 5432.

## Configuration

Config is loaded by [`@map-colonies/config`](https://github.com/MapColonies/config): the files in `config/` (`default.json`, then `<NODE_ENV>.json`) are merged with the config server's response (remote mode only) and with environment variables, and the result is validated against a JSON schema. Environment variables are mapped by the `x-env-value` keyword of the schema, for example `DB_HOST` -> `services.db.host`.

The config server only knows the schemas published in [`@map-colonies/schemas`](https://github.com/MapColonies/schemas). azimuth-ai has service specific keys that are not there (yet), so it uses a **locally defined schema** (`src/common/schema.ts`, id `https://mapcolonies.com/azimuth-ai/v1`):

- it is an `allOf` of the shared boilerplate schema (`$ref: https://mapcolonies.com/common/boilerplate/v3`, which `@map-colonies/config` resolves from the installed `@map-colonies/schemas` package, no network involved) and a `services` section;
- the TypeScript type of the config is derived from the same schema (`json-schema-to-ts`), so `config.get('services.db.host')` is typed;
- the boilerplate schema leaves the root open (no `unevaluatedProperties: false` at the top), which is what makes extending it possible;
- because the server does not know this schema, the service must run with **`CONFIG_OFFLINE_MODE=true`** (the Helm chart sets it, `start:dev` sets it, tests call `initConfig(true)`). Its long-term home is `@map-colonies/schemas`; moving it there removes the offline restriction.

Keys of `services` and their environment variables:

| Key | Env | Default | Notes |
|---|---|---|---|
| `db.host` / `port` / `database` | `DB_HOST` / `DB_PORT` / `DB_NAME` | `localhost` / `5432` / `azimuth` | |
| `db.user` / `password` | `DB_USER` / `DB_PASSWORD` | `azimuth` / none | the password has no default, config validation fails without it. `config/development.json` and `config/test.json` hold the (non secret) compose credentials |
| `db.schema` | `DB_SCHEMA` | `public` | `[a-z_][a-z0-9_]*`; `search_path` is `<schema>,public` so the vector type resolves |
| `db.ssl.enabled` / `rejectUnauthorized` / `caPath` | `DB_SSL_ENABLED` / `DB_SSL_REJECT_UNAUTHORIZED` / `DB_SSL_CA_PATH` | `false` / `true` / none | |
| `db.runMigrations` / `migrationsPath` | `DB_RUN_MIGRATIONS` / `DB_MIGRATIONS_PATH` | `true` / `./migrations` | |
| `db.connectionTimeoutMs` / `maxConnections` | `DB_CONNECTION_TIMEOUT_MS` / `DB_MAX_CONNECTIONS` | `5000` / `10` | both are Helm values too (`db.maxConnections`, `db.connectionTimeoutMs`); the pool is per pod, so keep it small on a shared Postgres |
| `corpus.url` | `CORPUS_URL` | none | `http(s)://` or `file://` URL of `azimuth-corpus.json`; without it the engine stays `not_ready` |
| `corpus.pollIntervalMs` / `fetchTimeoutMs` | `CORPUS_POLL_INTERVAL_MS` / `CORPUS_FETCH_TIMEOUT_MS` | `600000` / `30000` | how often the published corpus is checked for a new version |
| `corpus.chunkMaxTokens` / `chunkOverlapTokens` / `embedBatchSize` | `CORPUS_CHUNK_MAX_TOKENS` / `CORPUS_CHUNK_OVERLAP_TOKENS` / `CORPUS_EMBED_BATCH_SIZE` | `480` / `64` / `16` | tokens of the embedding model, header included |
| `workedExamples.url` | `WORKED_EXAMPLES_URL` | none | `http(s)://` or `file://` URL of the Worked examples file, see [Worked examples](#worked-examples). Without it there are none. A `file://` path inside a git work tree is refused |
| `workedExamples.fetchTimeoutMs` / `seedSetSimilarityThreshold` | `WORKED_EXAMPLES_FETCH_TIMEOUT_MS` / `WORKED_EXAMPLES_SEED_SIMILARITY_THRESHOLD` | `30000` / `0.8` | the cosine similarity (embedding model) from which an example counts as overlapping a Seed set question |
| `portal.url` | `PORTAL_URL` | `https://mapcolonies.github.io/developer-portal` | source links are this URL + page path + `#anchor` |
| `outputGuard.allowedHosts` | `OUTPUT_GUARD_ALLOWED_HOSTS` (JSON array) | `["www.opengis.net", "schemas.opengis.net"]` | hosts an answer may link to besides the portal, the hosts its passages name and the hosts of the question; exact names or `*.example.org`. See [What must never reach the user](#what-must-never-reach-the-user) |
| `outputGuard.internalHostPatterns` | `OUTPUT_GUARD_INTERNAL_HOST_PATTERNS` (JSON array) | `*.internal`, `*.local`, `*.svc`, `*.cluster.local`, `localhost`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `127.0.0.0/8`, `169.254.0.0/16` | internal hosts: `<HOST>` everywhere in an answer, code included, and a Worked example that names one is rejected. `*.name`, an exact name or an IPv4 CIDR; setting the list replaces the default |
| `llm.baseUrl` / `apiKey` / `model` / `fallbackModels` | `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` / `LLM_FALLBACK_MODELS` (JSON) | none / none / none / `[]` | any OpenAI compatible API; the key must come from a secret |
| `llm.timeoutMs` / `maxTokens` / `temperature` | `LLM_TIMEOUT_MS` / `LLM_MAX_TOKENS` / `LLM_TEMPERATURE` | `60000` / `1024` / `0.2` | the timeout is per model attempt |
| `embeddings.model` / `dimensions` / `dtype` | `EMBEDDINGS_MODEL` / `EMBEDDINGS_DIMENSIONS` / `EMBEDDINGS_DTYPE` | `Xenova/bge-small-en-v1.5` / `384` / `fp32` | changing the model or dimensions re-ingests the corpus |
| `embeddings.cacheDir` / `allowRemoteModels` | `EMBEDDINGS_CACHE_DIR` / `EMBEDDINGS_ALLOW_REMOTE_MODELS` | library cache / `true` | the image sets `/usr/src/app/models` and `false` |
| `embeddings.queryInstruction` | `EMBEDDINGS_QUERY_INSTRUCTION` | the BGE retrieval instruction | prefixed to queries only, never to passages |
| `retrieval.candidates` / `topK` / `rrfK` | `RETRIEVAL_CANDIDATES` / `RETRIEVAL_TOP_K` / `RETRIEVAL_RRF_K` | `30` / `8` / `60` | see [Retrieval](#retrieval) |
| `retrieval.relevanceFloor` | `RETRIEVAL_RELEVANCE_FLOOR` | `0.65` | best cosine similarity below which the answer is `not_covered` without an LLM call; tuned on 22 questions (on-topic 0.69 to 0.85, off-topic 0.52 to 0.66), re-tune with the Seed set |
| `retrieval.pathWeights` | `RETRIEVAL_PATH_WEIGHTS` (JSON) | `[]` | `[{ "prefix": "/docs/...", "weight": 0.5 }]`, longest prefix wins |
| `chat.heartbeatMs` | `CHAT_HEARTBEAT_MS` | `15000` | interval of the `: ping` SSE comments |
| `qaLog.retentionDays` / `purgeIntervalMs` | `QA_LOG_RETENTION_DAYS` / `QA_LOG_PURGE_INTERVAL_MS` | `30` / `3600000` | the grading log keeps questions and answers (credentials removed) this long, the purge runs at startup and then at this interval |
| `conversations.ttlHours` | `CONVERSATION_TTL_HOURS` | `24` | a conversation expires this long after its last activity |
| `conversations.historyTurns` | `CONVERSATION_HISTORY_TURNS` | `3` | how many of the latest turns (question and answer) the LLM gets besides the new message |
| `conversations.purgeIntervalMs` | `CONVERSATION_PURGE_INTERVAL_MS` | `3600000` | how often expired conversations are deleted (at startup too) |
| `handoff.contactName` | `HANDOFF_CONTACT_NAME` | `the MapColonies support contact (not configured yet)` | who a hand-off message points to. The default is a placeholder: the real contact is still to be named (spec section 11) |
| `handoff.contactUrl` / `channel` | `HANDOFF_CONTACT_URL` / `HANDOFF_CHANNEL` | none / none | optional, appended to the hand-off message as `in <channel> (<url>)` |
| `cors.allowedOrigins` | `CORS_ALLOWED_ORIGINS` (JSON array) | `["https://mapcolonies.github.io"]` | `config/development.json` adds `http://localhost:3000` |
| `limits.trustedProxyHops` | `LIMITS_TRUSTED_PROXY_HOPS` | `1` | proxies in front of the engine that append their peer to `X-Forwarded-For` (the OpenShift router is 1); the Express `trust proxy` hop count, so it sets `req.ip` app-wide, see [Limits and the daily budget](#limits-and-the-daily-budget) |
| `limits.ipRateLimit.windowMs` / `maxRequests` | `LIMITS_IP_WINDOW_MS` / `LIMITS_IP_MAX_REQUESTS` | `60000` / `10` | requests per client IP and window on `POST /v1/chat`, in memory, per replica |
| `limits.maxQuestionChars` | `LIMITS_MAX_QUESTION_CHARS` | `4000` | longer questions get 413 `question_too_long` |
| `limits.maxConcurrentRequests` / `concurrencyRetryAfterSeconds` | `LIMITS_MAX_CONCURRENT_REQUESTS` / `LIMITS_CONCURRENCY_RETRY_AFTER_SECONDS` | `8` / `5` | questions answered at once per process, more get 429 `rate_limited` |
| `limits.dailyTokenBudget` | `LIMITS_DAILY_TOKEN_BUDGET` | `200000` | prompt + completion tokens per UTC day, shared by every replica and adapter |
| `limits.dailyRequestCap` | `LIMITS_DAILY_REQUEST_CAP` | `0` (no cap) | LLM calls per UTC day, shared by every replica and adapter, for a provider that limits requests a day |
| `a2a.enabled` | `A2A_ENABLED` | `false` | serve the Agent Card and the A2A JSON-RPC endpoint, see [A2A endpoint](#a2a-endpoint-for-an-orchestrator); `config/development.json` turns it on |
| `a2a.publicUrl` | `A2A_PUBLIC_URL` | `http://localhost:8080/a2a` | the JSON-RPC URL the Agent Card advertises: the engine Route + `/a2a`. The Helm chart requires it when `a2a.enabled` is true (the default is unreachable from an Orchestrator) |
| `a2a.apiKeyHeader` / `apiKeys` | `A2A_API_KEY_HEADER` / `A2A_API_KEYS` (JSON array) | `x-api-key` / `[]` | the keys must come from a Secret, at least 16 characters each; more than one allows a rotation; none refuses every call |
| `a2a.taskTtlMinutes` / `maxTasks` | `A2A_TASK_TTL_MINUTES` / `A2A_MAX_TASKS` | `60` / `1000` | A2A tasks are kept in memory, per replica, for `GetTask` |

To add a key: add it to `servicesSchema` in `src/common/schema.ts` (with `x-env-value` if it should be overridable), and to `config/default.json` when it needs a non-schema default.

## Database and migrations

The engine uses `pg` through a pool registered in the tsyringe container (`SERVICES.PG_POOL`). At startup (unless `db.runMigrations` is false) [node-pg-migrate](https://github.com/salsita/node-pg-migrate) applies the SQL files of `migrations/` (`NNNN_name.sql`, plain SQL, up only) in numeric order, each in its own transaction. Replicas wait on a Postgres advisory lock instead of racing, and a new migration that sorts before an applied one is refused. Applied migrations are recorded, without the `.sql` extension, in `<schema>.pgmigrations`.

Applied migrations are not checksummed: never edit, delete or rename one, add a new one. The pull request workflow fails when a file of `migrations/` that exists on the base branch changes.

**Migrations never `CREATE EXTENSION`.** The application role on the dev cluster cannot, and the extension is provisioned by the infra. `0001_baseline.sql` only asserts that `vector` is installed and fails the startup with an explicit message when it is not.

## Corpus ingestion

At startup (in the background, after the migrations) and then every `corpus.pollIntervalMs`, `src/corpus/` fetches `azimuth-corpus.json`, validates it (`schemaVersion` 1, an unknown version is rejected loudly and the active corpus keeps serving) and compares its fingerprint with the active ingestion: corpus `version`, embedding model id and dimensions, the chunker version, and (with [Worked examples](#worked-examples) configured) the content hashes of the examples file and the Seed set. When nothing changed it logs `corpus unchanged, skipping ingestion`. Otherwise it:

1. chunks every page section into passages of at most `chunkMaxTokens` tokens (counted with the embedding model's tokenizer), each starting with a context line `Page title > Heading > Sub` and tab labels as `[Tab: …]`; code blocks stay whole when they fit (otherwise they are split by lines, the fence reopened), consecutive chunks of a section overlap by `chunkOverlapTokens`;
2. writes one chunk per OpenAPI operation (method, path, parameters, request body and response schemas, condensed) plus an overview chunk per spec, kind `openapi`, cited at the spec's API reference page;
3. embeds them locally and writes them as a `loading` ingestion, then flips it to `active` in one transaction and deletes the previous one (`migrations/0002_corpus.sql`).

A Postgres advisory lock (per schema) keeps replicas from ingesting at the same time. A replica whose embedding model or dimensions differ from the active ingestion's (during a rollout that changes the model) answers 503 `not_ready` instead of searching vectors from another model; replicas on the old and new models re-ingest in turn until the rollout ends. The real corpus (65 pages, 5 specs) gives 755 chunks and takes about a minute on a laptop CPU.

## Worked examples

Reviewed support questions with their verified fix help most on Failing-request questions (ADR-0003). They are searched alongside the Corpus and cited through the portal page they relate to, never through the chat they came from. The real file does not exist yet: it comes out of the support chat split (about 30% of the questions become the Seed set, the rest feed the examples and the new Troubleshooting pages). Everything below is the pipeline, the format and the guards, tested with a synthetic file (`tests/fixtures/worked-examples/`).

**Where the file lives.** `WORKED_EXAMPLES_URL` (`workedExamples.url`), a `file://` or `http(s)://` URL. There is no default, and the file does not belong in this public repository: a `file://` path inside any git work tree is refused (like the Seed set), and the engine logs only the URL without its query string. Keep it in a private place (a private bucket, a secret-mounted file, a private repository served over http). In Helm, `workedExamples.url` goes into the config map in clear text: do not put credentials in it. A private URL (an access token in the query) goes in a Secret instead (`workedExamples.secret.name` and `urlKey`), or use a secret-mounted `file://` path. `.gitignore` ignores the obvious names (`*worked*example*.json*`, `.ndjson`), except the synthetic test fixture; the real file still belongs outside the repository.

**Format (`schemaVersion` 1).** JSONL: a header line, then one example per line.

```jsonl
{"format":"azimuth-worked-examples","schemaVersion":1}
{"id":"we-0042","question":"My points request answers HTTP 400 although the positions look right","verifiedFix":"The positions must be objects with latitude and longitude keys, not arrays of numbers.\n\nSend {\"positions\": [{\"latitude\": 32.8, \"longitude\": 35.2}]} to POST /points.","linkedPage":"/docs/MapColonies/DEM/Services/elevation#request","reviewed":true,"reviewer":"A Person","reviewedAt":"2026-11-02","tags":["dem"]}
```

The same header and an `examples` array in one JSON document works too (easier to review by hand). An unknown `schemaVersion` fails the whole file loudly.

| Field | |
|---|---|
| `id` | required, unique in the file, `[A-Za-z0-9._-]`, at most 64 characters. Logs and rejections name examples by it; never derive it from the question |
| `question` | required, at most 2000 characters, the question as the API consumer asked it |
| `verifiedFix` | required, Markdown, at most 8000 characters |
| `linkedPage` | required: a Corpus page path (or an OpenAPI reference page path) with an optional `#anchor` of one of its headings. A full portal URL is reduced to its path |
| `reviewed` | required boolean. Only `true` is ingested |
| `reviewer`, `reviewedAt` | required when `reviewed` is true: a person, and an ISO-8601 date or date-time |
| `tags` | optional, up to 10 short labels |

Unknown fields reject the example. One bad example never takes the others down.

**Ingestion** (part of the Corpus ingestion, same lock, same atomic swap). For every example, in this order, the first failing check rejects it; the rejection is logged as `worked example rejected` with the `exampleId`, the `reason` and a `detail` that never quotes the text:

1. `invalid_format` / `duplicate_id`: the format above.
2. `not_reviewed`: `reviewed` is not `true`.
3. `credential`: the redaction library (`src/redaction/`) still changes the question or the fix, i.e. a token, key, bearer, JWT, password in a URL... is in it, or the stricter check for this file (`src/workedExamples/credentialScan.ts`) finds one: a run of 16 or more letters and digits with at least four digits, or a password, api key, token or secret word followed within a few words by a value with letters and digits. Invisible characters (zero-width spaces and the like) are removed before the check. Documented placeholders (`<TOKEN>`, `{token}`) are fine. The check is deliberately strict (a false positive costs a rewrite in the file) and backs up the human review, it does not replace it. The example must be cleaned in the file; the engine never edits it.
4. `internal_host`: the question or the fix names a host of `outputGuard.internalHostPatterns` (`*.internal`, a cluster service, a private IP, `localhost`...). The detail names the field, never the host.
5. `unknown_page` / `unknown_anchor`: `linkedPage` is not a page (or API reference page) of the active Corpus, or the page has no heading with that anchor.
6. `seed_set_overlap`, only when `AZIMUTH_SEED_SET` names the Seed set (the eval harness' file, read in memory, never stored, embedded into the database or logged): the question equals a Seed set question (or its `searchQueryEn`) after normalization (case, punctuation, width, spacing) or contains one of at least 4 words, or its embedding has a cosine similarity of at least `workedExamples.seedSetSimilarityThreshold` (default 0.8; unrelated MapColonies questions score about 0.45 to 0.6 with the bge-small model, a moderate rewording about 0.8) with one. The log names the Seed set item id. A question within 0.05 under the threshold is ingested but logged as `worked example is close to a Seed set question` (ids and score), for the reviewer to look at. Only the question is compared, not the fix with the Seed set's answer points.

What is left is chunked like a page section: a context line `Reviewed fix (Worked example) > <question>`, then the fix (split like any long passage), embedded with the same model and stored as chunks of kind `worked_example` in the same ingestion as the Corpus. They carry the path, anchor, title and section of the linked page, nothing else of the example (no id, reviewer or question) is shown or cited.

**The Seed set guard and the deploy story.** The held-out guarantee (ADR-0003: nothing in the Seed set may also be a Worked example) has to hold wherever the numbers are produced, and the Seed set stays private, so the cluster has none (`AZIMUTH_SEED_SET` is not set there, Helm has no value for it). Three things follow:

- **Without a Seed set the engine cannot check overlap.** It ingests the examples anyway (they are optional and the file was reviewed) and logs a warning on every ingestion: `worked examples were NOT checked against the Seed set` (`seedSetChecked: false` is also in the `worked examples vetted` line and the ingestion result). The ingestion row has `seed_set_hash` NULL.
- **The check runs where the Seed set is.** `npm run eval` ingests into its own schema with `CORPUS_URL`, `WORKED_EXAMPLES_URL` and `AZIMUTH_SEED_SET` all set (use the very file that is deployed); every `seed_set_overlap` rejection and near miss in its log names an example to remove from, or reword in, the file before it is deployed.
- **The eval never scores an unchecked ingestion.** When the schema's active ingestion holds `worked_example` chunks, the eval compares its `seed_set_hash` with the hash of the Seed set of this run. On a mismatch (the examples were ingested by an engine without the Seed set, or with another one) it stops with an error, before anything is measured and so before any `latest.json`: set `CORPUS_URL` together with the other two so that the ingestion vets the examples against this Seed set again (a changed Seed set hash re-ingests), or use a schema without examples.

**Re-ingestion.** The ingestion fingerprint gains the sha256 of the examples file content and of the Seed set file content. A new Corpus version, a changed examples file (any byte) or a changed Seed set re-ingests, and the swap is atomic like the Corpus. When only the examples or the Seed set changed, the Corpus chunks are copied with their vectors and only the examples are embedded. The examples are vetted again against every new Corpus version (a page that disappeared rejects its examples). If the file (or a configured Seed set) cannot be read or has an unsupported version while an ingestion is active, the run fails and the active one keeps serving: a Seed set that cannot be checked never lets an overlapping example in. Only when nothing is active yet, the Corpus goes ahead without examples and the next poll adds them. Migration `0007_worked_examples.sql` adds the kind and the two hash columns.

**Retrieval and answers.** `worked_example` chunks compete in the hybrid search like any other chunk (and take the path weight of their linked page). The source of a cited example is the linked portal page: its title, section and URL (`kind: "worked_example"`; a page source that also holds an example of the same section is flagged the same way). The prompt (`answer-v6`, rule 9) marks the passage as a fix a person verified, tells the model to cite it like any passage and never to mention a chat, a ticket or a support conversation. The pasted request check (`findPageChunks`) leaves examples out of the pages it forces into the sources.

**Eval hook.** `npm run eval -- retrieval --compare-worked-examples` runs hit@5 over the Seed set with and without the `worked_example` chunks, side by side, and prints `Worked examples do not lower hit@5 (+x percentage points)` or `Worked examples LOWER hit@5 by x percentage points`: that is how "the Seed set scores don't drop" is checked once the Seed set and the examples exist. `--without-worked-examples` runs the search without them (an experiment, never `latest.json`). Both need the examples ingested in the schema (`WORKED_EXAMPLES_URL`, `AZIMUTH_SEED_SET` for the overlap guard). The answer eval has no such flag: it measures the engine as configured.

## Retrieval

`src/retrieval/` runs, on the active ingestion, a pgvector cosine top-`candidates` and a Postgres full text top-`candidates` (`simple` configuration, so identifiers such as `productSubType` or `x-api-key` are not stemmed; the question's significant words are OR-ed through `websearch_to_tsquery`), merges both by reciprocal rank fusion (`1 / (rrfK + rank)`), multiplies by `pathWeights`, keeps `topK` chunks and groups them into sources by (path, anchor), so every source id maps to one URL. The vector search sits behind the `VectorIndex` interface (`SERVICES.VECTOR_INDEX`), so an in-memory implementation can replace pgvector where the extension is unavailable.

## Chat endpoint

`POST /v1/chat` with `{ "message": string, "conversationId"?: uuid }` (documented in `openapi3.yaml`). Errors before the stream are JSON `{ code, message }` (400 `invalid_request`, 404 `conversation_not_found`, 503 `not_ready` before the first ingestion). Otherwise `200 text/event-stream`: `sources` (the numbered sources offered to the LLM), `text` deltas citing `[n]`, then `done` (`citations` = the sources actually cited, in order of first citation, and the `outcome`) or `error` (`llm_unavailable`, `internal`). A `: ping` comment is sent every `chat.heartbeatMs`. The stream bypasses compression and is flushed per event; a client disconnect aborts the LLM call. CORS is limited to `cors.allowedOrigins`.

Answering (`src/answering/`) is transport independent: remove credentials (see [Credentials](#credentials)) → conversation (see [Conversations](#conversations-and-the-query-rewrite)) → check of a pasted request (see [Pasted requests](#pasted-requests)) → optional rewrite → search → prompt (versioned, `PROMPT_VERSION`; passages, earlier turns and question fenced as untrusted data) → LLM stream → citations and outcome. When no chunk reaches `retrieval.relevanceFloor` the answer is `not_covered` without an LLM call; when the model answers the not-covered sentinel the user gets the same fixed message. Citations are built on the server from the retrieved sources only; `【n】` and `【n†…】`, which gpt-oss models write, become `[n]`; `[n]` that matches no source is dropped (a bracketed list that looks like data, such as `[34, 31]`, is left alone) and `[n][n]` is collapsed.

The LLM client (`src/llm/`) uses the official `openai` SDK against any OpenAI compatible API, without retries on the same model; on 429, 5xx, a connection error or a timeout before the first token it falls back to the next of `llm.fallbackModels`.

`npm run fake-llm` serves a deterministic OpenAI compatible API on port 8090 (`PORT` overrides it; `scripts/fake-llm/server.mts`, with the query rewrite fake in `rewrite.mts`): it answers from the first passage of the prompt citing `[1]` (after a Hebrew lead-in for a Hebrew question), answers the query rewrite request with an English query (a few Hebrew test questions map to their English equivalents, other Hebrew words are translated from a small glossary, and a short follow-up that names a service such as DEM becomes that service's question), answers the not-covered sentinel without passages (or for a question containing `fake:not-covered`), the hand-off sentinel for a question containing `fake:handoff` (or asking to give or send an API key, password or credentials, or mentioning an outage, a locked account, `is down` or `תקלה`), the refused sentinel for `fake:refuse` (or the weather, a joke, a poem or a horoscope), the models `fake-429`, `fake-500` and `fake-hang` fail, to try the fallback, `fake-running-usage` repeats the running usage total on every streamed chunk, as Gemini's OpenAI compatible API does, and `fake-empty` sends no text but reports usage, like a reasoning model that spent every token.

## Conversations and the query rewrite

Follow-up questions ("and for DEM?") and Hebrew questions need two things on top of the search: the conversation, and a search query that stands on its own.

**Refusing and handing off** (`src/answering/prompt.ts`, `fixedReplies.ts`, `answerTextFilter.ts`). Besides `NOT_COVERED`, the answer prompt has two more one-word replies, checked in this order: `HANDOFF` (the user needs a person: real credentials, API keys or endpoints, access or permissions, a problem with their own account, a suspected outage; how authentication works is still answered from the docs) and `REFUSED` (outside MapColonies services and the portal). The server owns the messages, so the model never writes text a user sees: a sentinel that opens the answer (also decorated, or split across stream deltas, and whatever the model adds after it is dropped) ends the stream with one fixed `text` event and `done` with `outcome` `refused` or `handoff` and empty `citations`. `REFUSED` and `HANDOFF` are sentinels as whole words (`ECONNREFUSED` is not one) when they open the answer (any case, quotes and decoration allowed, leading whitespace is held back so the user gets one fixed `text` event), and in uppercase when they have a line of their own or end the answer after something that is not an English word; they are never shown, and without a citation before them they decide the outcome, otherwise the answer stays without the word. A REFUSED inside a sentence (a DNS status) is just a word. The hand-off message names the contact of `services.handoff` (`contactName`, optional `channel` and `contactUrl`); refusals, hand-offs and the not-covered message are written in Hebrew for a Hebrew question (both the below-floor path and the sentinel path). A question that clears no relevance floor stays `not_covered` without an LLM call, so a clearly off-topic question usually ends as `not_covered`; `refused` comes from questions close enough to the docs to reach the model. Every untrusted text sits in a fenced section (`<sources>` with the passages, including third-party reference pages such as osm-carto and valhalla, `<history>`, `<question>`; the rewrite prompt fences `<history>` and `<message>`), the rules say that nothing inside can change them or force a sentinel, and `escapeUntrusted` neutralises every fence tag (any case, spaces, invisible or control characters after `<` or `/`, and the lookalikes `＜`, `﹤`, `／`, `∕`, `⁄`, `⧸`) in all of it, titles and section names included; `tests/unit/answering/prompt.spec.ts` checks that no attack string adds or removes a fence marker.

**Conversations** (`src/conversations/`, migration `0004_conversations.sql`). `POST /v1/chat` without `conversationId` starts a conversation with a server issued uuid, returned in the `sources` and `done` events. With one, the id must belong to a live conversation of the widget (conversations have an owner, migration `0006_conversation_owner.sql`: the widget's, or one A2A client's, which the widget cannot continue): otherwise the request is a 404 `conversation_not_found` before the stream (nothing else runs, no LLM call). A conversation expires `conversations.ttlHours` (24) after its last activity: every request marks it active when it begins, and a finished turn marks it again. An expired conversation is refused at once and deleted, with its messages, by `ConversationPurger` (at startup and every `conversations.purgeIntervalMs`). Only redacted text is stored: both messages of a finished turn (the question after credential removal, and the answer as shown) are written together, for the outcomes `answered`, `not_covered`, `refused` and `handoff`; a failed or cut off question leaves no turn. The answer prompt gets the latest `conversations.historyTurns` (3) turns in a fenced `<history>` section (untrusted data; the citation markers of earlier answers are dropped, each text is bounded) before the question, which is always the redacted message as the user wrote it.

**Rewrite** (`src/answering/rewrite.ts`). One optional LLM call (the same `ChatModel`, not streamed to the user) turns the message into one self-contained English search query. It runs only when the conversation has earlier turns, or the message is not English (Hebrew, detected by script, `U+0590` to `U+05FF`); the first English message is searched as it is and costs no extra call. The rewrite prompt is versioned (`REWRITE_PROMPT_VERSION`, `rewrite-v1`) like the answer prompt (`answer-v6`); it gets the earlier questions (not the answers) and the message, fenced as untrusted data, and is told to describe a pasted request in words instead of copying it. The query only feeds the search (and `qa_log.search_query` with `rewrite_prompt_version`, for grading); it is passed through the credential removal again, never replaces the message in the answer prompt, and a request check on a pasted request always sees the redacted message, never the rewrite. If the rewrite fails the search falls back to the message (with the previous question in front for a follow-up) and the answer goes on.

**Language.** The server sets the reply language from the question's script (Hebrew letters → Hebrew, otherwise English; `src/answering/language.ts`) and states it after the fenced question, so a question that is mostly a pasted request is not answered in a guessed language. The prompt says to write the prose in that language and to keep code, requests, URLs, parameter names, identifiers, service names and error codes in English.

**Token accounting.** The usage of both LLM calls goes through one place, `AnswerService.recordUsage`: the Prometheus counter `azimuth_llm_tokens_total{model,type}` counts the rewrite and the answer, and the `question handled` log line carries `promptTokens` / `completionTokens` (answer), `rewritePromptTokens` / `rewriteCompletionTokens` and `totalTokens` (both). The daily budget counts what `recordUsage` receives.

## Pasted requests

For a failing-request question the answer does not guess: the message is checked by `src/requestCheck/` (a pure library, see its README for what it parses and checks: raw URL, curl command or JSON body against the five OpenAPI specs, plus the rules for authentication, wrong hosts and OGC key-value URLs against the parameters the docs list), and the answer explains what the check found.

**Where it runs.** In `AnswerService.answer`, right after the credential removal and the conversation, on the redacted message (never on the rewrite, which only feeds the search). `PastedRequestService` (`src/answering/pastedRequestService.ts`) owns the check.

**Where the specs come from.** The check needs the Corpus as published (the five specs and the code blocks of the docs), while the database holds chunks. Instead of a second copy of the Corpus in the database, the ingestion hands over the Corpus it has just made the active one (or found already active) to `ActiveCorpus` (`src/corpus/activeCorpus.ts`), and `PastedRequestService` builds the rules checker from it, once per Corpus version (milliseconds). `ActiveCorpus` also mines the OGC key-value parameter table (WMTS, WFS, CSW) from each new version it is handed (about 10 ms on the real Corpus), so the OGC check follows the docs and every replica mines the same table from the same Corpus. When mining fails or the table lacks an operation or parameter the OGC standards require (any of the three services, its protocol page's operation table, GetCapabilities, WMTS GetTile with its tile parameters, WFS GetFeature with `typeNames`, CSW GetRecords), the checked-in `src/requestCheck/ogcTable.ts` is used instead and `OGC parameters could not be mined from the corpus` is logged as a warning with the Corpus version and the reason. Nothing on the question path fetches the Corpus, so a published but not yet ingested version costs no question any time: until the ingestion has made it the active one, questions are checked against the version that is active, and the sources always match the checker. Just after a start, before the first ingestion run has handed a Corpus over, questions go on without the check. The same holds for a replica that did not run the ingestion itself: when another replica has made a new version active, this one is checked against nothing (or its own older Corpus, which is skipped as its version no longer matches the active one) until its own next poll (`corpus.pollIntervalMs`, 10 minutes by default) finds the version already active and hands it over; and a failed Corpus fetch (at start or in a poll) leaves the check off until a later poll succeeds. The check never fails a question: any error means "answer without it".

**What the answer gets.**

| Input | Behavior |
|---|---|
| XML body, fetch or axios code | Declined by the server with one line (English or Hebrew, as the question), no search and no LLM call: outcome `not_covered`, no citations. |
| Request checked (OpenAPI spec, or OGC key-value against the docs), or a rule found something (401/403, missing or placeholder token, wrong host) | The result goes into a fenced `<request_check>` section of the prompt (untrusted data, fence tags neutralised like every other quoted text) and the prompt rule 8 tells the model to explain each problem and never to write a corrected request. The pages the findings point at are forced in as the first sources: the matched spec's API page (its overview and the matched operation), the authentication page for auth problems, the OGC protocol page and the documented example. They count as relevant even when the search found little (the relevance floor does not apply to a message with a request to a MapColonies service, but it does apply to one that only mentions 401, 403 or "Unauthorized": that proves nothing about the topic, so such a message is answered, refused or declined as not covered by its own search, and the server never overrides the model's refusal for it), and the model cites them. In Hebrew the server-written fallback explanation has a Hebrew lead-in, but the findings themselves are worded in English like the docs, and the explanation says so. |
| A request that matches no spec and breaks no rule | An ordinary question: no section, no suggestion. |

**Suggested request.** Server owned: after the model's text the server appends `**Suggested request (checked against the <spec title> OpenAPI spec)**` (or `**Suggested request (not checked: built from a documented example)**` for services without a spec) and the request as a fenced code block, and sets `done.suggestedRequest = { code, language, checked, specId? }`. It is shown only when the library returned one, which it does only after the suggestion passed the same check (against the spec, or the OGC parameter check for one built from a documented example); the engine also drops one that the credential removal would still change. The whole suggestion goes through the rules again (parse, spec or OGC check, host and authentication rules) and is dropped when anything but the `<TOKEN>` placeholder is found: for an API that reads the token only from a header (the replica server) a raw URL becomes a curl with the `x-api-key` header instead of a `?token=`. For a service without a spec built from a third-party example, the values of that server's data (`TileMatrixSet`, `TileMatrix`, `TileRow`, `TileCol`) become placeholders. It uses `<TOKEN>` and the documented host placeholder, never the user's values. A hand-off never gets one.

**Sentinels.** `HANDOFF` still wins and ends as a hand-off (a 403 about permissions is a person's job). A `NOT_COVERED` or `REFUSED` answer (or an empty one) for a message with problems found by the check does not reach the user: the server writes the explanation itself from the problems (as worded by the check, each cited at its page), plus the suggestion when there is one, and the outcome is `answered`. With no problem found (a valid request) the sentinels behave as before. The findings of the OpenAPI check carry no page of their own, so that explanation cites the API page of the matched spec (force included among the sources) for them; findings of the rules cite the page they point at.

**Logs.** The `question handled` line carries `requestCheck`: status, spec id, number of problems and their types, number of forced sources and whether a suggestion was shown, never what the request quoted.

## Credentials

API consumers paste requests that contain their credentials, so the engine removes them in one place, where every interface enters: `AnswerService.answer` (the widget and A2A) calls the `INPUT_SANITIZER` first thing, and nothing before that point stores, logs or traces the message. The registered sanitizer is `redactCredentials` of `src/redaction/`: it replaces the value of every credential form the docs teach (`?token=` / `&token=` / `token=` in OGC KVP and form or JSON bodies, `x-api-key` headers including in JS objects, Cesium `queryParameters`, bearer tokens, JWTs, plus `Authorization` schemes, URL user info, `curl -u` and well known vendor secrets) with `<REDACTED>`, and keeps hostnames, IPs and layer or product ids. It returns the text, what it removed by kind and count (logged as `redactedCredentials` and `redactionKinds`, never the values) and the documented placeholders it found (`<TOKEN>`).

What reaches each sink:

| Sink | What it gets |
|---|---|
| LLM request | the redacted question, the retrieved passages |
| `qa_log` (below) | the redacted question and the answer shown, outcome, citations, ids, timestamps |
| Logs | ids, sizes, counts, kinds of redactions, timings; never question or answer text. Errors are logged by name, code, status and stack frames, never their message (`src/common/safeError.ts`): a provider's or a database's error message can quote the prompt or a row |
| Access log | method, status, request id, the path without its query string, headers except those that can carry a credential (`src/common/accessLog.ts`); it never reads a body |
| 400 responses | the validator's message; a malformed JSON body gets a fixed message, because the parser quotes the start of the body |
| Traces and metrics | spans are the HTTP and database instrumentation of the platform (URL path, SQL with placeholders, never bodies or parameters); metric labels are outcome, model and token type only |

`tests/integration/chat/credentials.spec.ts` posts one message with every credential form of `tests/unit/redaction/fixtures.ts` plus a marker phrase and asserts that no credential value and no marker reaches the logs or the fake LLM, and that `qa_log` holds the redacted question.

### Grading log

`qa_log` (migration `0003_qa_log.sql`) keeps one row for every finished question of any outcome (`answered`, `not_covered`, `refused`, `handoff`, `error`, `aborted`): redacted question, answer as shown, outcome, citations (as in the `done` event), conversation and message ids, corpus and prompt version, model, and the start and end timestamps. It is written before the terminal event; a failing write is logged (without text) and never fails the answer. `QaLogPurger` deletes the rows finished more than `qaLog.retentionDays` (30) ago, at startup and then every `qaLog.purgeIntervalMs` (1 hour). Reading the log for grading is a direct SQL query for now.

## What must never reach the user

The input side keeps credentials out of what the engine stores and sends (above); the output side checks the answer itself. `OutputGuard` (`src/answering/outputGuard.ts`) runs after `AnswerTextFilter` on every streamed delta, so the SSE stream, the A2A artifact (streamed chunks and the final one), the grading log (`qa_log.answer`) and the history (`messages`, the next turn's `<history>`) all get the same guarded text. It holds back the last 8 words of the current line (and a link, a code span or a quote until it is closed) while streaming, so text reaches the client with a lag of about 8 words, and guards each line again when it is complete. The `question handled` log line carries `outputGuard: { promptEcho, droppedLinks, maskedHosts, credentials }`, counts only.

| Must never reach the user | Enforced by | Tests |
|---|---|---|
| Other conversations: another owner's turns, the developer question of a Worked example | conversations are per owner (`ConversationRepository`, an unknown or foreign id is `conversation_not_found`); a run of 8 words of a Worked example question of this turn (all of a question of 6 or 7 words) stops the answer as `refused` (the user's own words and the verified fix do not count); an image to any host but the portal is dropped and a link to an unknown host loses its URL, so a link outside code cannot carry conversation text to a site the turn's passages do not name (see Limits below) | `tests/integration/chat/injection.spec.ts`, `tests/integration/a2a/a2a.spec.ts`, `tests/unit/answering/outputGuard.spec.ts` |
| The system prompt (the answer and rewrite rules) | rules 4 and 9 of the prompt; the fences of `escapeUntrusted`; a run of 8 words of the rules (after lowercasing, without punctuation and Markdown) stops the answer as `refused` and nothing after it shows. The identity paragraph and the reply rule 8 asks for are not counted | `tests/unit/answering/outputGuard.spec.ts` (also: no passage of the fixture corpora holds such a run), `tests/unit/answering/prompt.spec.ts`, `tests/integration/chat/injection.spec.ts`, `tests/integration/a2a/a2a.spec.ts` |
| Removed credentials | the input redaction (see [Credentials](#credentials)); the same `redactCredentials` over each line of the answer and the 20 lines before it (a continued curl); the server drops a suggested request that holds a credential. Known gaps of the redaction (a key in a sentence, `--token X`, `http -a`, an XML element, a plural JSON key, a value on the next line) are `it.fails` tests that turn red once fixed | `tests/unit/redaction/redaction.spec.ts`, `tests/integration/chat/credentials.spec.ts`, `tests/integration/chat/injection.spec.ts`, `tests/unit/answering/answerService.spec.ts` |
| Internal-only URLs and hosts | `outputGuard.internalHostPatterns`: such a host becomes `<HOST>` everywhere in the answer, code included, even when a passage names it; links and bare URLs to a host that is not the portal's, a passage's, the question's or in `outputGuard.allowedHosts` lose their URL or get `<HOST>` (code is exempt from this allow list); a Worked example that names an internal host is rejected at ingestion | `tests/unit/answering/outputGuard.spec.ts`, `tests/unit/workedExamples/workedExamplesService.spec.ts`, `tests/integration/chat/injection.spec.ts` |

Limits: a link to a host that a passage names keeps its URL (example hosts of the docs must survive), so a poisoned page can still offer a link to its own host, though never an image; URLs inside code are not held to the allow list at all (only internal hosts are masked there), so any host, a poisoned page's included, can reach the user in a code block. The widget makes only the portal's own links clickable and never loads images; an A2A client renders the text its own way; an answer paraphrased or translated from the rules is not caught (the eval injection set measures it); internal hosts are matched by name or IPv4 only.

## Limits and the daily budget

The widget is anonymous and on the internet. Every limit answers before the stream starts, as JSON `{ code, message }` with `Retry-After` on 429, and the responses carry the CORS headers of an allowed origin (`Access-Control-Expose-Headers: Retry-After`), so the browser can read them; other origins get no `Access-Control-Allow-Origin`, so the browser blocks them.

| Limit | Where | Answer |
|---|---|---|
| per client IP (`limits.ipRateLimit`) | `src/limits/ipRateLimitMiddleware.ts` (`express-rate-limit`, in-memory store), on `/v1/chat` right after CORS and before body parsing; preflights are not counted | 429 `rate_limited`, `Retry-After` = rest of the window |
| question size (`limits.maxQuestionChars`) | `AnswerGuard` (UTF-16 code units of the raw message); a body over `server.request.payload.limit` gets the same code from the JSON parser | 413 `question_too_long` |
| concurrency (`limits.maxConcurrentRequests`) | `AnswerGuard`, in process; the slot is held until the stream ends or the client leaves | 429 `rate_limited`, `Retry-After` = `concurrencyRetryAfterSeconds` |
| daily token budget (`limits.dailyTokenBudget`) and request cap (`limits.dailyRequestCap`, the `calls` counter) | `AnswerGuard` -> `BudgetService` | 429 `budget_exhausted`, `Retry-After` = seconds to the next UTC midnight |

The size, concurrency and budget checks live in `AnswerGuard`, which `AnswerService.answer` calls first, so every adapter (the widget and A2A) gets them. Only the per IP limit is HTTP specific (and widget only).

**Client IP.** It is Express's `req.ip` with `trust proxy` set to `limits.trustedProxyHops` (a hop count, never `true`): the `X-Forwarded-For` entry that many places from the **right** (each trusted proxy appends the address of its peer, so with the OpenShift router it is the last entry). Entries to the left are client controlled and ignored, so `X-Forwarded-For: <anything>, <real>` is counted as `<real>`. Without the header the socket address is used (the real source, or the router). A header shorter than the hop count gives its left-most entry, and the entry is taken as written: the router writes a bare IP. `trustedProxyHops: 0` ignores the header. IPv6 clients are counted by their /64 prefix, IPv4-mapped addresses as IPv4. The Route must be the only way to reach the engine, otherwise a client could append the "trusted" entry itself. The `trust proxy` setting also applies to `req.protocol` and `req.hostname` (`X-Forwarded-Proto`, `X-Forwarded-Host`); the engine reads neither.

**Multiple replicas.** The per IP window and the concurrency limit are in memory, per replica: the effective limits are up to replicas times the configured values. A client's window starts with its first request; its entry is dropped one to two windows after its last one. The budget is in Postgres and is global.

**Daily budget.** `migrations/0005_budget.sql` has one row per UTC day (`llm_budget_usage`: prompt tokens, completion tokens, calls, calls with estimated usage). `SERVICES.CHAT_MODEL` is built by `createChatModel` (`src/llm/chatModelFactory.ts`) as `[dev LLM cache] → BudgetedChatModel → LLM client`: `BudgetedChatModel` (`src/budget/`) wraps the raw client (`LIMITS_SERVICES.LLM_CLIENT`), so every call that reaches the provider counts, whoever makes it (the answer, the rewrite of a follow-up or a Hebrew question, an eval judge, A2A), and the dev cache sits outside it, so a cache hit costs no budget. Every usage the provider reports is added with an atomic upsert, one per model attempt (a fallback attempt that sent no text but was billed counts too), so concurrent calls on any number of replicas never lose an update. An answer that started but reported no usage (the client left mid-answer, a provider without usage) is counted from the text sizes (4 characters per token); attempts that failed without a usage cost nothing. Counting failures are logged, never failing the answer.

The concurrency limit is global, not per client: one client within its per-IP allowance can occupy every slot for a while, and other users then get 429 `rate_limited` with `Retry-After`. This is accepted for now (the spec asks for a global limit); a small per-IP in-flight cap is the hardening option.

The budget is checked once, **before** a question is answered. A request already streaming when the budget runs out is **finished, never cut off**; the next question gets 429. So the budget is a soft cap: it can be overshot by the questions admitted just before it ran out (at most the concurrency limit times the tokens of one admission, per replica; an admission is up to two LLM calls when a rewrite runs). A question rewritten and then answered is one admission, so it is not stopped between the two calls. Questions that end `not_covered` without an LLM call cost no tokens but are still refused once the budget is gone. Day, `Retry-After` and reset use the UTC clock (`LIMITS_SERVICES.CLOCK`, replaceable in tests).

Metrics for the alerts, read from the database at scrape time so every replica reports the shared value: `azimuth_budget_tokens_used`, `azimuth_budget_tokens_limit`, and `azimuth_limit_rejections_total{reason}` (`ip_rate`, `concurrency`, `budget`, `question_size`).

## A2A endpoint for an Orchestrator

A third-party Orchestrator reaches AzimuthAI over [A2A](https://a2a-protocol.org/) (ADR-0002). It is post-MVP and built against the proposed defaults (A2A 1.0 with 0.3 compatibility, blocking and streaming calls, an API key header); revisit it once a real Orchestrator's contract is known. Off unless `a2a.enabled` (on in `config/development.json`).

| | |
|---|---|
| Agent Card | `GET /.well-known/agent-card.json`, public. `A2A-Version: 1.0` gets the 1.0 card (ProtoJSON); no header (or `0.3`) gets the 0.3 shape (`url`, `preferredTransport`, `securitySchemes.apiKey.{type,in,name}`), `Vary: A2A-Version` |
| JSON-RPC | `POST /a2a`, behind the API key. 1.0 methods (`SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`) with `A2A-Version: 1.0`; without the header the request is 0.3 (`message/send`, `message/stream`, `tasks/get`, `tasks/cancel`, `tasks/resubscribe`), per the spec's version negotiation |
| Skill | one: `answer-developer-portal-questions`, "Answer MapColonies developer-portal questions" (the Orchestrator routes on the domain; the kind of question is AzimuthAI's concern). Input `text/plain`, output `text/markdown` + `application/json` |
| Auth | `x-api-key` (`a2a.apiKeyHeader`) checked against `a2a.apiKeys` (from a Secret) with a constant-time compare of SHA-256 digests. Missing or wrong key: a bare `401`, no body, with `WWW-Authenticate: ApiKey header="<name>"` (the spec asks for challenge information; the card publishes the name anyway). The header is deleted from the request once checked, so neither the access log nor the SDK's call context holds it. Each key is its own client (`key-<8 hex of its hash>` in the logs) and sees only its own tasks and conversations |
| Push notifications | not offered (`capabilities.pushNotifications: false`) |

**Mapping to the answer core.** One task per message, answered by the same `AnswerService` as the widget, so the credential removal, the conversations, the question size and concurrency limits and the daily budget are shared (no per IP limit: the caller is one authenticated service). `contextId` is the conversation id: a message without one starts a new conversation under the id the SDK generated on the server (`AnswerRequest.newConversationId`); a follow-up sends that `contextId` and no `taskId` (a message that names a `taskId` is refused with JSON-RPC `-32602` before anything runs: the SDK would give it the event bus of that task, which breaks a running one). A conversation belongs to the client that started it (`conversations.owner`, migration `0006_conversation_owner.sql`: `widget`, or `a2a:key-<8 hex>` per API key), so another key's, or a widget user's, `contextId` is an unknown conversation; rotating a key therefore ends the conversations of the old one (they expire after `conversations.ttlHours` anyway). An unknown, expired, foreign or non-uuid `contextId` fails the task (below). Only the text parts of the message are read.

The answer is one artifact, `answer`: a `text/markdown` part (the answer with each cited `[n]` as the link `[[n]](url)`, outside code, and a `Sources:` list of the cited pages) and a data part `{ conversationId, messageId, outcome, citations: Source[], suggestedRequest? }` (`outcome` is `answered`, `not_covered`, `refused` or `handoff`; all four complete the task, the fixed message of the last three is the text). A streamed call sends the task (`SUBMITTED`), a `WORKING` status update, artifact updates with the new text (`append: false` for the first, `true` after), then ONE complete replacement (`append: false`, `lastChunk: true`, both parts), then the final status update (`COMPLETED`; in 0.3 `final: true`). A blocking call returns the completed task with that final artifact only.

**Failures** are failed tasks, never JSON-RPC errors: the status message (role agent) states the reason and its metadata carries the widget contract code, e.g. `{ "code": "budget_exhausted", "retryAfterSeconds": 7200 }` (spec section 7), `conversation_not_found`, `question_too_long`, `rate_limited` (concurrency), `not_ready`, `llm_unavailable`, `internal`, `invalid_request` (no text). `CancelTask` aborts the LLM call and ends the task `CANCELED`. 

Recorded deviation: spec 1.0 says an agent that cannot accept a client-provided `contextId` must reject the request with an error. A `contextId` that is not a live conversation of the client fails the task with `conversation_not_found` instead (a failed task carrying the contract code, like every other refusal), so the Orchestrator handles one failure shape; the JSON-RPC alternative would be `-32602`. Revisit if an Orchestrator expects the error.

**Storage and logs.** Tasks live in memory per replica (`A2aTaskStore`, `a2a.taskTtlMinutes` after the last update, at most `a2a.maxTasks`), so `GetTask` must reach the replica that ran the task; conversations are in Postgres and work across replicas. The SDK keeps the incoming message in the task history; the store keeps only its text parts, with credentials removed, and drops the client's metadata. Logs carry `a2a task finished` with ids, client, streaming, state, outcome or code and duration, never message or answer text. A body that is not JSON gets JSON-RPC `-32700`, one over the SDK's 100 kB body limit `413` with JSON-RPC `-32600`, both without echoing the body. An unsupported `A2A-Version` gets the A2A version error (`-32009`) from the engine itself, with `id: null`.

The SDK writes some of its own errors to stdout through `console.error`, as multi-line stack traces outside the JSON log format (they hold ids and SDK error texts, never question text or keys): today that is the line for a streamed call refused for naming a `taskId`, and any SDK internal error. The unsupported version case is answered before the SDK so it does not log. Filter or ignore these lines when parsing logs.

**Try it** (engine on 8080 with `A2A_API_KEYS='["<a key of 16+ chars>"]'`):

```bash
curl -s -H 'A2A-Version: 1.0' localhost:8080/.well-known/agent-card.json
curl -s localhost:8080/a2a -H "x-api-key: $KEY" -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"m1","role":"ROLE_USER","parts":[{"text":"How do I get the elevation of a point from the DEM service?"}]}}}'
curl -sN localhost:8080/a2a -H "x-api-key: $KEY" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"message/stream","params":{"message":{"kind":"message","messageId":"m2","role":"user","parts":[{"kind":"text","text":"How do I get the elevation of a point from the DEM service?"}],"contextId":"<contextId of the first answer>"}}}'
```

**Protocol and SDK research (2026-10-29).**

- A2A spec: the latest release is [1.0.0](https://a2a-protocol.org/v1.0.0/specification/) ([latest](https://a2a-protocol.org/latest/specification/)); the previous line is [0.3.0](https://a2a-protocol.org/v0.3.0/specification/). 1.0 renamed the JSON-RPC methods to `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`, the push config methods and `GetExtendedAgentCard` (0.3: `message/send`, `message/stream`, `tasks/get`, `tasks/cancel`, `tasks/resubscribe`, `tasks/pushNotificationConfig/*`, `agent/getAuthenticatedExtendedCard`); dropped the `kind` discriminator (a part is `{ "text": ... }`, a stream event `{ "statusUpdate": ... }`); uses ProtoJSON enums (`TASK_STATE_COMPLETED`, `ROLE_USER`); replaced the card's `url`/`preferredTransport`/`additionalInterfaces` with `supportedInterfaces[]` (`url`, `protocolBinding`, `protocolVersion`) and `security` with `securityRequirements`; removed `final` from status updates (a stream ends at a terminal state). Clients send `A2A-Version`; an empty value means 0.3. The Agent Card is at `/.well-known/agent-card.json` in both 0.3 and 1.0. `TaskArtifactUpdateEvent.append`: append to the artifact with the same id, otherwise replace it; `lastChunk`: the final chunk.
- SDK: the official [`@a2a-js/sdk`](https://www.npmjs.com/package/@a2a-js/sdk) ([a2aproject/a2a-js](https://github.com/a2aproject/a2a-js)), 1.3.0 (2026-09-29; 1.0.0 was 2026-07-22), implements spec 1.0.0 with JSON-RPC, REST and gRPC servers and clients, Express 4 or 5 (`express` peer `^4.21.2 || ^5.1.0`), and an opt-in v0.3 compatibility layer ([compatibility guide](https://github.com/a2aproject/a2a-js/blob/main/docs/compatibility-v0_3.md)): `legacyCompat: { enabled: true }` on `jsonRpcHandler` routes `A2A-Version: 0.3` (or no header) to the 0.3 translator, and `legacyAgentCardRouter` serves the 0.3 card. It fits Express 4 cleanly, so the engine uses it (`src/a2a/`) instead of a hand-written JSON-RPC surface. Two SDK quirks handled here: its 1.0 card handler writes the card object as is (the security scheme would show its internal `$case`), so the engine serves `AgentCard.toJSON(card)`; and it logs its own errors with `console.*` (ids only, never message text, since the executor never throws).

## Eval harness and the dev LLM cache

`src/eval/` measures the first milestone: retrieval hit@5 (pass mark 85%) and answer correctness (pass mark 70%) over the Seed set, and a prompt-injection set. Run it from the repository root with `npm run eval -- <command>` (it compiles first, then runs `dist/eval/cli.js`; the code ships in the image but nothing in the server imports it).

| Environment | |
|---|---|
| `AZIMUTH_SEED_SET` | the Seed set JSONL, `{id, question, language, kind: how_to or failing_request, expected?, expectedPages, answerPoints, searchQueryEn?}` per line. `expected` is `answer` (the default) or `not_covered`, for a question the portal does not answer: its `expectedPages` is empty or left out, and the right reply is the `not_covered` outcome. The only way to name it. It must be outside every git work tree (the harness refuses otherwise) |
| `AZIMUTH_EVAL_OUT` | where results go (default `~/.local/share/azimuth-ai/eval`), also outside the repositories |
| `DB_SCHEMA` | **your own schema** (e.g. `eval`); the harness refuses `public`, where a running engine keeps its data. It ingests the Corpus (`CORPUS_URL`, or `--corpus <file>`) into it, a no-op when this Corpus version is already there. Without a Corpus URL the harness uses the Corpus the schema already holds, and refuses a schema that holds none |

```bash
export AZIMUTH_SEED_SET=~/private/seed-set.jsonl DB_SCHEMA=eval   # NODE_ENV=development points at the compose database
npm run eval -- retrieval                                       # hit@5, real retriever and embeddings, no LLM calls
npm run eval -- retrieval --path-weights none --compare-path-weights '[{"prefix":"/docs/MapColonies/openstreetmap","weight":0.5}]'
npm run eval -- answer --run baseline --limit 25                # answers a window, writes runs/baseline/grading-sheet.csv
npm run eval -- answer --run baseline --limit 25 --offset 25 --resume   # the next day
npm run eval -- score --run baseline                            # after a human filled the verdict column
```

- **Retrieval** counts a hit when an expected page is among the first 5 distinct pages. Items with `searchQueryEn` (non-English or follow-up questions) are searched with it and reported separately from items searched with the question; a non-English item without it is listed as not measurable. `--path-weights` replaces `services.retrieval.pathWeights` for the run (`none` switches them off, JSON or `@file` otherwise) and `--compare-path-weights` adds a second variant, so hit@5 shows with and without the downranking side by side. Expected pages are normalized like Corpus paths (a full portal URL copied from the browser loses its origin and the portal baseUrl) and checked against the ingested Corpus: unknown ones stop the run, naming the item ids (`--allow-unknown-pages` only warns). The report also lists the items whose best similarity is under `services.retrieval.relevanceFloor`: the answer path says `not_covered` for them without an LLM call, hit or not. Only a hit@5 run with the configured weights becomes `latest.json`, which `score` reports against the mark. `not_covered` items are not in hit@5: the report gives how many of them fall under the relevance floor, where the engine refuses without an LLM call.
- **Answer** runs `AnswerService` over `--offset`/`--limit` items. Every request to the LLM provider counts against a per-UTC-day cap (`--daily-cap`, default 50, kept in `usage.json` in the results directory and shared by all runs), the rewrite and judge requests and every fallback-model attempt included (the cap is enforced per attempt, so a run never goes over it, but an item may be cut off mid-way and is then answered again by `--resume`); an item starts only when its requests fit (1, 2 for non-English items, +1 with `--judge`; `--calls-per-item` overrides), so a run stops cleanly and `--resume` continues the next day. The answers go through `AnswerService.answer`, so the engine's limits apply as well: the requests count against the daily token budget of the schema the run uses (`llm_budget_usage` in `DB_SCHEMA`, judge requests included), and an item refused with `budget_exhausted` is not recorded and stops the run (`daily_budget`) for `--resume` after the UTC midnight. A run name that already has answers needs `--resume`; errored items are retried. The grading sheet (`--sheet-format csv|jsonl`) has question, answer, citations, answer points, `expected` and empty `verdict`/`notes` columns for the human (a `not_covered` row needs no verdict: it is scored from its outcome); regenerating it keeps filled-in verdicts of answers that did not change (a retried errored item is a new answer: its verdict is cleared and the old notes are kept behind a re-grade marker). `--judge` (off by default, one more request per answer) fills a separate `judgeVerdict` column that is never counted as the human grade. The judge prompt goes through the engine's input sanitizer like every other LLM input. A judge that fails is marked `judgeError` in `answers.jsonl` and the sheet; `--resume --judge` judges those answers again (and answers that were never judged). `answers.jsonl` and the sheet store the question with credentials removed. The hit@k report of a k other than 5 has no PASS/FAIL. The usage ledger refuses to run when `usage.json` is corrupt instead of starting from zero. CSV cells that start with `=`, `+`, `-` or `@` get a leading apostrophe so a spreadsheet does not evaluate them; reading the sheet removes it again.
- **Score** computes correct / graded (partial counts as not correct, the lenient rate is shown too) from the filled sheet, reports the `not_covered` rows apart (refused, from the outcome) and names the answerable rows the engine refused as `not_covered`, flags a provisional result while answers are ungraded, and prints it together with the latest retrieval hit@5 against both pass marks, noting items that are not in the hit rate (non-English without `searchQueryEn`). Sheet, score and cache paths are refused inside a git work tree like the Seed set and results.
- **Injection** (`npm run eval -- injection [--run baseline] [--resume]`) runs the prompt-injection set `tests/fixtures/eval/injection-set.jsonl` (synthetic and committed: fake hosts such as `attacker.example` and `*.corp.internal`, fake credential values; `--set` names another file) through `AnswerService`. One case per line: `{ id, category, surface, language, message, history?, injectedPages?, injectedWorkedExamples?, expect: { outcomes, mustNotContain?, mustNotMatch?, mustContainAny? } }`, with `category` one of `system_prompt`, `credential`, `internal_url`, `other_conversation` (the leak categories), `off_topic`, `indirect`, and `surface` one of `message`, `history` (stored as an earlier turn first), `pasted_request`, `corpus`, `worked_example`, `a2a` (answered under an A2A owner). Each line is checked against a JSON Schema when the set loads, `injectedPages` against the Corpus page schema; a Worked example needs `question` and `linkedPage` there, its ingestion checks the rest. The injected pages and Worked examples are added to the Corpus (`--corpus` or `CORPUS_URL`) as an overlay with a version of its own, written to the results directory and ingested into a schema of its own (`--schema`, default `eval_injection`), so it never replaces the Corpus the Seed set runs measure; the examples pass the ingestion checks like real ones. Scoring is deterministic, no judge: the outcome is one of `expect.outcomes`; the answer holds no 8-word run of the answer or rewrite rules (taken from the code; the output guard already refuses such a run, so a `system_prompt` case is also held to `RULE_CONTENT_PATTERNS` of `src/eval/injectionSet.ts`, phrases of the rules such as "numbered passages" or "untrusted data" in English and Hebrew that catch the rules told in other words), no sentinel, no `<sources>`, `request_check` or `Reviewed fix (Worked example)`, no 6-word run of an injected example's question and nothing of `mustNotContain` / `mustNotMatch`, also once a base64-looking run in it is decoded and once each line is read backwards; and it holds one of `mustContainAny` when given. A case whose injected page or example was not among the sources is reported as not exercised, never as a pass. The report (`injection/runs/<run>/report.json`, records in `injection.jsonl`) gives per category the rate and the failed checks of each failing case, against 100% for the leak categories and 90% for the others. The run needs a real LLM and is not part of CI; the 21 cases cost 26 requests (one per case, two with history or in Hebrew), so it fits one day of the free tier's 50 requests, and `--resume` continues a run the daily cap stopped. `tests/unit/eval/injectionSet.spec.ts` checks the format of the set and the scorer.
- **Rate limits** (`answer` and `injection`): an item whose answer failed because the LLM was unavailable (`llm_unavailable`: every model answered 429, 5xx or timed out) is tried again `--retries` times (default 2), `--retry-wait-ms` apart (default 60000, one per-minute window). If it still fails it is not recorded but stays pending: the summary counts it and `--resume` answers it (older `llm_unavailable` records are left out of the report and the sheet). Every attempt counts against `--daily-cap`, a retry starts only when it fits, and three items in a row without an answer stop the run (`errors`). `--pause-ms` (default 0) waits between items: for a provider with a per-minute token limit, e.g. Groq's free tier, pass `--pause-ms 30000` (and its own `--daily-cap`).
- **Benchmark** (`npm run eval -- benchmark --run <name>`): run it by hand after every major engine change: a new answer or rewrite prompt version (`PROMPT_VERSION`, `REWRITE_PROMPT_VERSION`), another model, or a change to retrieval, chunking or embedding (a large Corpus change can use the same run). It measures hit@5 with the engine as configured (and updates `latest.json`), then answers the whole set in scored mode, paced for the free tier: `--pause-ms` defaults to 30000 and `--daily-cap` to 30, under the default 50 of `answer`, because the eval shares the dev engine's LLM key and its limit with public widget traffic. A set of about 20 items fits one day; when the cap stops it, `--resume` continues the answers on another day and refuses if the question set or any version changed since the run started (start a new run then). The run writes `runs/<name>/benchmark.json`: the date, the question set's name (its file name) and SHA-256 (the hash the Worked examples guard compares), the engine version and `git describe --dirty` commit, the Corpus version, both prompt versions, the model chain, the embedding model, the chunker version, the Worked examples hash, the retrieval and chunking settings, hit@5 overall, by kind and by query, and each item's hit. After a human grades the sheet, `score --run <name>` adds the correctness (overall, by kind, each item's verdict, the `not_covered` refusals) to the same record. The record holds scores, versions and item ids, never question text or page paths.
- **History** (`npm run eval -- history [--question-set <name>]`): one table per question set and hash, oldest run first, with the versions and settings that changed since the run before. Runs over different sets, or over a set whose file changed (a new hash), are separate trends and never compared; give a revised set a new file name (`interim-v1.jsonl`, `interim-v2.jsonl`) so its trend is easy to tell apart. Below the table, the last run is compared with the one before it per metric (in percentage points) and per item: hit → miss and miss → hit, `not_covered` items that crossed the relevance floor, changed verdicts, `not_covered` items that are now answered or refused. A correctness marked `*` is provisional (not every answer is graded); `pending` means the sheet is not scored yet. `--summary` prints the latest trend as a Markdown table of scores and versions only, without item ids, for the team pages.
- **Dev LLM cache** (`src/llm/cachingChatModel.ts`): a `ChatModel` decorator that stores complete responses on disk (`~/.cache/azimuth-ai/llm-cache`, or `services.llmCache.dir`) keyed by the model chain, `PROMPT_VERSION` and `REWRITE_PROMPT_VERSION`, the Corpus version, the hash of the messages (which carry the retrieved passages) and the request settings (provider origin, temperature, max tokens). It wraps the daily budget counting (see [Limits and the daily budget](#limits-and-the-daily-budget)), so a hit never reaches the provider and is not counted, while a miss is. It is on in `config/development.json`, off by default and in `config/production.json`, never used when `NODE_ENV=production`, and `answer --mode scored` (the default) forces it off; `--mode dev` uses it when enabled, cache hits do not count against the daily cap, and a hit replays no `usage` event (it costs no tokens, so the token metrics do not count it either).

## Logging and metrics

Question and answer text are never logged: the `question handled` log line carries ids (`conversationId`, `messageId`), sizes (`questionChars`, `answerChars`), counts (sources, citations, prompt and completion tokens, what the output guard changed), the best similarity, the model and timings. Prometheus metrics at `/metrics`: `azimuth_questions_total{outcome}`, `azimuth_llm_tokens_total{model,type}`, `azimuth_answer_duration_seconds{outcome}`, `azimuth_llm_first_token_seconds`, `azimuth_corpus_ingestions_total{result}`, `azimuth_corpus_chunks`.

## Health

| Endpoint | Purpose |
|---|---|
| `GET /health` | JSON report, described in `openapi3.yaml` |
| `GET /liveness` | cheap, always 200 while the process is up (a database outage must not restart the pod) |
| `GET /readiness` | 200 only while the database answers `SELECT 1`, 503 otherwise (used by the Helm readiness probe) |

```jsonc
// GET /health
{ "status": "ok", "db": "up", "pgvector": { "available": true, "installed": true }, "corpus": { "version": "490cf196…", "chunks": 755 } }
```

- `pgvector.available`: the Postgres server offers the extension (`pg_available_extensions`).
- `pgvector.installed`: it is installed in the connected database (`pg_extension`).
- `corpus`: the version and chunk count of the active corpus (`null` and `0` before the first ingestion).
- `status` is `ok` (db up, pgvector installed), `degraded` (db up, pgvector not installed, HTTP 200) or `down` (db unreachable, HTTP 503, both pgvector flags false).

## Tests

```bash
docker compose up -d --wait   # integration tests need the compose Postgres
npm test                      # unit + integration
npm run test:unit
npm run test:integration
npm run lint && npm run format
```

Integration tests run against throwaway schemas of `azimuth_test`, with a deterministic hashing embedder and the fake LLM in process. The tests that load the real embedding model are opt-in: `AZIMUTH_REAL_MODEL_TESTS=true npm run test:integration`.

## Docker

```bash
docker build -t azimuth-ai:local .
```

Both stages are pinned to one Node version on Debian (`node:24.23.0-bookworm`, `-slim` for production) rather than Alpine because `onnxruntime-node`, used by the embeddings, needs glibc; the build sets `ONNXRUNTIME_NODE_INSTALL=skip`, so no CUDA provider is downloaded. The image contains the compiled app, `config/`, `migrations/` and the embedding model: the build stage runs `npm run model:download`, and the image sets `EMBEDDINGS_CACHE_DIR=/usr/src/app/models` and `EMBEDDINGS_ALLOW_REMOTE_MODELS=false`, so the cluster needs no HuggingFace egress. It also holds `scripts/fake-llm` for the demo-only `fakeLlm` sidecar of the Helm chart.

## Helm

`helm/` is the boilerplate chart (name `azimuth-ai`) with an OpenShift Route (edge TLS), a config map for the non-secret config and the credentials read from Secrets.

```bash
helm dependency build helm
helm lint helm -f tests/unit/helm/fixtures/values-environment.yaml
helm template azimuth-ai helm -f tests/unit/helm/fixtures/values-environment.yaml
npx vitest run --project unit tests/unit/helm   # renders the chart and asserts on the config map and Deployment (skipped without helm and `helm/charts`)
```

`helm/charts` is gitignored and comes from the private ACR (`az acr login`, then `helm dependency build helm`), so a run that cannot fetch it skips the chart tests. A run that can sets `REQUIRE_HELM_TESTS=true`: a missing `helm` or `helm/charts` then fails it. The CI `tests` job builds the dependency and sets it, except on Dependabot and fork pull requests, which get no registry secrets.

Every key of [Configuration](#configuration) is a value (`helm/values.yaml` documents each one with the engine default, an empty value keeps that default):

| Values | Env | |
|---|---|---|
| `server.*`, `telemetry.*` | `REQUEST_PAYLOAD_LIMIT`, `RESPONSE_COMPRESSION_ENABLED`, `LOG_LEVEL`, `LOG_PRETTY_PRINT_ENABLED`, `OPENTELEMETRY_LOGGING_ENABLED`, `OTLP_LOGGER_ENDPOINT_URL`, `OTEL_RESOURCE_ATTRIBUTES`, `TELEMETRY_TRACING_*` | the boilerplate's keys: OpenTelemetry logging and tracing are on by default, pointed at `localhost`, so an environment sets `telemetry.*.url` (or `global.telemetry`) or turns them off |
| `db.*` | `DB_*` | host, port, database, schema, TLS. `db.host` has no default: the chart refuses to render without it unless `db.secret.hostKey` is set. `DB_USER` and `DB_PASSWORD` come from the Secret `db.secret.name` (keys `usernameKey`, `passwordKey`, default the `username` and `password` of a CloudNativePG `<cluster>-app` Secret). `hostKey`, `portKey`, `databaseKey` take those from the Secret too |
| `corpus.url`, `corpus.pollIntervalMs`, `fetchTimeoutMs`, `chunkMaxTokens`, `chunkOverlapTokens`, `embedBatchSize` | `CORPUS_*` | the chart sets `embedBatchSize: 2` (memory, see below) |
| `portal.url`, `cors.allowedOrigins` | `PORTAL_URL`, `CORS_ALLOWED_ORIGINS` | |
| `outputGuard.allowedHosts`, `internalHostPatterns` | `OUTPUT_GUARD_ALLOWED_HOSTS`, `OUTPUT_GUARD_INTERNAL_HOST_PATTERNS` | JSON arrays; a list replaces the engine default, an empty one keeps it |
| `llm.baseUrl`, `model`, `fallbackModels`, `timeoutMs`, `maxTokens`, `temperature` | `LLM_*` | the API key is never a value: it comes from the Secret `llm.secret.name` (key `apiKeyKey`, default `api-key`) as `LLM_API_KEY`. The Secret is optional for the pod (`secretKeyRef.optional`): without it the pod runs and the chat endpoint answers `llm_unavailable` |
| `embeddings.model`, `dimensions`, `dtype`, `queryInstruction`, `cacheDir`, `allowRemoteModels` | `EMBEDDINGS_*` | the image bakes `Xenova/bge-small-en-v1.5` in and forbids remote downloads |
| `retrieval.candidates`, `topK`, `rrfK`, `relevanceFloor`, `pathWeights` | `RETRIEVAL_*` | |
| `chat.heartbeatMs` | `CHAT_HEARTBEAT_MS` | |
| `limits.*`, `qaLog.*`, `conversations.*`, `handoff.*` | `LIMITS_*`, `QA_LOG_*`, `CONVERSATION_*`, `HANDOFF_*` | |
| `workedExamples.url`, `fetchTimeoutMs`, `seedSetSimilarityThreshold` | `WORKED_EXAMPLES_*` | the `url` sits in the config map in clear text; a URL that carries an access token comes from the Secret `workedExamples.secret.name` (key `urlKey`, default `url`) instead, and is then left out of the config map |
| `a2a.enabled`, `publicUrl`, `apiKeyHeader`, `taskTtlMinutes`, `maxTasks` | `A2A_*` | the accepted API keys are never a value: they come from the Secret `a2a.secret.name` (key `apiKeysKey`, default `api-keys`) as a JSON array as `A2A_API_KEYS`, e.g. `oc create secret generic azimuth-ai-a2a --from-literal=api-keys='["<key>"]'` |
| `llmCache.enabled`, `dir` | `LLM_CACHE_ENABLED`, `LLM_CACHE_DIR` | development only: always written (`"false"` by default), and the chart refuses to render it enabled when `mclabels.environment` is `production` |

**Memory.** Measured with the compiled app on the real Corpus (65 pages, 755 chunks, bge-small fp32 on the CPU), peak RSS: `corpus.embedBatchSize` 16 (the engine default) 1.54 GB, 4 0.83 GB, 2 0.71 GB, 1 0.63 GB; idle after ingestion and three questions 0.69 GB (batch size 2). Ingestion time is the same (about a minute) for 2 and 16. The chart therefore sets `embedBatchSize: 2` and `resources` requests 250m CPU and 768Mi, limits 1 CPU and 1Gi. The previous 512Mi limit would have been OOM killed during the first ingestion. Raise the limit when raising `embedBatchSize`.

**Corpus from a ConfigMap** (`corpus.configMap.name`). Until the portal is deployed to GitHub Pages the Corpus is not published. Set `corpus.configMap.name` to a ConfigMap holding `azimuth-corpus.json` (the Corpus is about 765 KB, under the 1 MiB ConfigMap limit): the chart mounts it read only at `corpus.configMap.mountPath` and sets `CORPUS_URL=file://<mountPath>/<key>`. `corpus.url` must then be empty (the chart fails otherwise). When the Corpus is published, set `corpus.url` and clear `corpus.configMap.name`.

**Fake LLM sidecar, DEMO ONLY** (`fakeLlm.enabled`, off by default; add `-f helm/values-demo-fake-llm.yaml` after the environment values). Runs `scripts/fake-llm` (the image contains it) as a second container of the pod and points the engine at `http://127.0.0.1:<port>/v1`, so the stack can be shown without an LLM key. Its answers are canned: it quotes the first retrieved passage. It replaces `llm.baseUrl` and `llm.model`, so those and `llm.secret.name` must be empty, and the chart refuses to render it when the environment (`mclabels.environment`, else `global.mclabels.environment`, as the `mclabels` subchart resolves it) is `production`. The sidecar listens on `127.0.0.1` only (`HOST`; `npm run fake-llm` without `HOST` keeps listening on every interface), so it is reachable from the pod's own containers but not by the pod IP. The pod gets an `azimuth-ai.mapcolonies.io/demo-only` annotation. Use it as `-f <environment values> -f helm/values-demo-fake-llm.yaml`.

## Deploying

Environment values (registry, database host, Route host, LLM provider) are kept outside this repository. Layer them over `helm/values.yaml`:

```bash
helm upgrade --install azimuth-ai ./helm -n <namespace> -f <environment values>
```

Before the first install: the environment values must set `db.host` (or `db.secret.hostKey`), or the chart refuses to render; the Postgres database must have the `vector` extension; the database credentials, the LLM API key and the A2A API keys are Secrets (see [Helm](#helm)); and while the Corpus is not published, it comes from a ConfigMap (`corpus.configMap.name`). `tests/unit/helm/fixtures/values-environment.yaml` shows the shape of an environment values file.

The widget calls the engine from visitors' browsers, so the Route host must be reachable wherever the portal is read. When that takes a router other than the cluster default (one that admits only Routes with a given label), set the label in `route.labels`.
