/* eslint-disable @typescript-eslint/naming-convention -- the keys are environment variable names */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, it, expect } from 'vitest';

/**
 * Renders the Helm chart (`helm template`, nothing is applied anywhere) and asserts on the rendered config map and Deployment: every config
 * key an operator needs reaches the pod as an environment variable. Skipped where `helm` or the chart dependency (`helm dependency build helm`,
 * private ACR) is not available, unless `REQUIRE_HELM_TESTS=true` is set (CI that can build the dependency sets it): then a missing helm
 * or chart dependency fails the run instead of silently skipping every assertion below.
 */
const CHART = path.resolve(__dirname, '../../../helm');

function helmAvailable(): boolean {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'ignore' });
    return existsSync(path.join(CHART, 'charts'));
  } catch {
    return false;
  }
}

function render(args: string[]): string {
  return execFileSync('helm', ['template', 'azimuth-ai', CHART, '-n', 'azimuth', ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function renderFails(args: string[]): string {
  try {
    render(args);
  } catch (error) {
    return (error as { stderr?: Buffer | string }).stderr?.toString() ?? String(error);
  }
  throw new Error('the chart was expected to refuse these values');
}

/** The `data` of the rendered config map: `KEY: "value"` lines (helm quotes every value with Go's %q, which JSON.parse reads back). */
function configMapData(rendered: string): Record<string, string> {
  const doc = rendered.split(/^---$/m).find((part) => /^kind: ConfigMap$/m.test(part)) ?? '';
  const data: Record<string, string> = {};
  for (const match of doc.slice(doc.indexOf('\ndata:')).matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*): (.*)$/gm)) {
    const [, key, raw] = match;
    data[key as string] = raw?.startsWith('"') === true ? (JSON.parse(raw) as string) : (raw ?? '');
  }
  return data;
}

function deploymentOf(rendered: string): string {
  return rendered.split(/^---$/m).find((part) => /^kind: Deployment$/m.test(part)) ?? '';
}

const ENV = ['-f', path.join(__dirname, 'fixtures', 'values-environment.yaml')];
const DEMO = ['-f', path.join(CHART, 'values-demo-fake-llm.yaml')];
const ALL_VALUES = [
  '--set',
  'corpus.pollIntervalMs=300000,corpus.fetchTimeoutMs=20000,corpus.chunkMaxTokens=400,corpus.chunkOverlapTokens=32,corpus.embedBatchSize=3',
  '--set',
  'embeddings.model=Xenova/other,embeddings.dimensions=768,embeddings.dtype=q8,embeddings.cacheDir=/models,embeddings.allowRemoteModels=false',
  '--set',
  'retrieval.candidates=40,retrieval.topK=6,retrieval.rrfK=50,retrieval.relevanceFloor=0.55,chat.heartbeatMs=10000',
  '--set-json',
  'retrieval.pathWeights=[{"prefix":"/docs/MapColonies/openstreetmap","weight":0.5}]',
  '--set-json',
  'outputGuard.allowedHosts=["www.opengis.net","docs.example.org"]',
  '--set-json',
  'outputGuard.internalHostPatterns=["*.corp.example","10.0.0.0/8"]',
  '--set',
  'llm.timeoutMs=45000,llm.maxTokens=800,llm.temperature=0.1',
  '--set',
  'db.maxConnections=4,db.connectionTimeoutMs=8000',
  '--set',
  'limits.dailyTokenBudget=2000000,limits.dailyRequestCap=900,qaLog.retentionDays=14,conversations.ttlHours=12,handoff.contactName=Dana,handoff.channel=#geo',
  '--set',
  'a2a.enabled=true,a2a.publicUrl=https://azimuth.example.test/a2a,a2a.apiKeyHeader=x-orchestrator-key,a2a.taskTtlMinutes=30,a2a.maxTasks=200',
  '--set',
  'workedExamples.url=https://examples.example.test/we.jsonl,workedExamples.fetchTimeoutMs=15000,workedExamples.seedSetSimilarityThreshold=0.75',
];

const HELM_AVAILABLE = helmAvailable();

describe.runIf(process.env.REQUIRE_HELM_TESTS === 'true' && !HELM_AVAILABLE)('helm chart prerequisites', () => {
  it('should have helm and the chart dependency when REQUIRE_HELM_TESTS=true (helm dependency build helm, needs az acr login)', () => {
    expect(HELM_AVAILABLE).toBe(true);
  });
});

describe.skipIf(!HELM_AVAILABLE)('helm chart', () => {
  describe('an environment values file', () => {
    // rendered in beforeAll, not in the describe body: vitest runs the body of a skipped describe too, and helm may be missing there
    let rendered = '';
    let env: Record<string, string> = {};

    beforeAll(() => {
      rendered = render(ENV);
      env = configMapData(rendered);
    });

    it('should point at the environment database and portal', () => {
      expect(env).toMatchObject({
        DB_HOST: 'postgres-rw.databases.svc',
        DB_PORT: '5432',
        DB_NAME: 'azimuth',
        DB_SCHEMA: 'public',
        DB_RUN_MIGRATIONS: 'true',
        PORTAL_URL: 'https://mapcolonies.github.io/developer-portal',
        CONFIG_OFFLINE_MODE: 'true',
      });
      expect(JSON.parse(env.CORS_ALLOWED_ORIGINS as string)).toEqual(['https://mapcolonies.github.io', 'http://localhost:3000']);
    });

    it('should read the Corpus from the mounted ConfigMap until it is published', () => {
      expect(env.CORPUS_URL).toBe('file:///etc/azimuth/corpus/azimuth-corpus.json');
      expect(deploymentOf(rendered)).toMatch(/- name: corpus\n\s+mountPath: "\/etc\/azimuth\/corpus"\n\s+readOnly: true/);
      expect(deploymentOf(rendered)).toMatch(/volumes:\n\s+- name: corpus\n\s+configMap:\n\s+name: "azimuth-corpus"/);
    });

    it('should configure the LLM without a key in the config map and keep the LLM cache off', () => {
      expect(env).toMatchObject({ LLM_BASE_URL: 'https://llm.example.test/v1', LLM_MODEL: 'primary-model', LLM_CACHE_ENABLED: 'false' });
      expect(JSON.parse(env.LLM_FALLBACK_MODELS as string)).toEqual(['fallback-model']);
      expect(Object.keys(env).filter((key) => /KEY|PASSWORD|SECRET|TOKEN$/.test(key))).toEqual([]);
      expect(deploymentOf(rendered)).toMatch(/name: LLM_API_KEY\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "azimuth-ai-llm"\n\s+key: "api-key"\n\s+# .*\n\s+optional: true/);
    });

    it('should read the database credentials from the Secret, and pull the image from the environment registry', () => {
      const deployment = deploymentOf(rendered);

      expect(deployment).toMatch(/name: DB_USER\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "azimuth-ai-db"/);
      expect(deployment).toContain('image: registry.example.test/infra/azimuth-ai:v0.1.0');
      expect(deployment).toContain('- name: "registry-pull"');
    });

    it('should size the pod for the ONNX embedder and keep the embed batch small', () => {
      expect(env.CORPUS_EMBED_BATCH_SIZE).toBe('2');
      expect(deploymentOf(rendered)).toMatch(/limits:\n\s+cpu: "1"\n\s+memory: 1Gi\n\s+requests:\n\s+cpu: 250m\n\s+memory: 768Mi/);
    });

    it('should expose an edge TLS Route and no fake LLM', () => {
      expect(rendered).toMatch(/kind: Route/);
      expect(rendered).toMatch(/termination: "edge"/);
      expect(rendered).not.toContain('fake-llm');
      expect(rendered).not.toContain('demo-only');
    });
  });

  it('should expose every config key an operator needs as a value', () => {
    const env = configMapData(render([...ENV, ...ALL_VALUES]));

    expect(env).toMatchObject({
      DB_MAX_CONNECTIONS: '4',
      DB_CONNECTION_TIMEOUT_MS: '8000',
      CORPUS_POLL_INTERVAL_MS: '300000',
      CORPUS_FETCH_TIMEOUT_MS: '20000',
      CORPUS_CHUNK_MAX_TOKENS: '400',
      CORPUS_CHUNK_OVERLAP_TOKENS: '32',
      CORPUS_EMBED_BATCH_SIZE: '3',
      EMBEDDINGS_MODEL: 'Xenova/other',
      EMBEDDINGS_DIMENSIONS: '768',
      EMBEDDINGS_DTYPE: 'q8',
      EMBEDDINGS_CACHE_DIR: '/models',
      EMBEDDINGS_ALLOW_REMOTE_MODELS: 'false',
      RETRIEVAL_CANDIDATES: '40',
      RETRIEVAL_TOP_K: '6',
      RETRIEVAL_RRF_K: '50',
      RETRIEVAL_RELEVANCE_FLOOR: '0.55',
      CHAT_HEARTBEAT_MS: '10000',
      LLM_TIMEOUT_MS: '45000',
      LLM_MAX_TOKENS: '800',
      LLM_TEMPERATURE: '0.1',
      LIMITS_DAILY_TOKEN_BUDGET: '2000000',
      LIMITS_DAILY_REQUEST_CAP: '900',
      QA_LOG_RETENTION_DAYS: '14',
      CONVERSATION_TTL_HOURS: '12',
      HANDOFF_CONTACT_NAME: 'Dana',
      HANDOFF_CHANNEL: '#geo',
      A2A_ENABLED: 'true',
      A2A_PUBLIC_URL: 'https://azimuth.example.test/a2a',
      A2A_API_KEY_HEADER: 'x-orchestrator-key',
      A2A_TASK_TTL_MINUTES: '30',
      A2A_MAX_TASKS: '200',
      WORKED_EXAMPLES_URL: 'https://examples.example.test/we.jsonl',
      WORKED_EXAMPLES_FETCH_TIMEOUT_MS: '15000',
      WORKED_EXAMPLES_SEED_SIMILARITY_THRESHOLD: '0.75',
    });
    expect(JSON.parse(env.RETRIEVAL_PATH_WEIGHTS as string)).toEqual([{ prefix: '/docs/MapColonies/openstreetmap', weight: 0.5 }]);
    expect(JSON.parse(env.OUTPUT_GUARD_ALLOWED_HOSTS as string)).toEqual(['www.opengis.net', 'docs.example.org']);
    expect(JSON.parse(env.OUTPUT_GUARD_INTERNAL_HOST_PATTERNS as string)).toEqual(['*.corp.example', '10.0.0.0/8']);
  });

  it('should read the A2A API keys and a private Worked examples URL from Secrets, never from the config map', () => {
    const rendered = render([
      ...ENV,
      '--set',
      'a2a.enabled=true,a2a.publicUrl=https://azimuth.example.test/a2a,a2a.secret.name=azimuth-ai-a2a',
      '--set',
      'workedExamples.url=https://examples.example.test/we.jsonl,workedExamples.secret.name=azimuth-ai-examples',
    ]);
    const env = configMapData(rendered);
    const deployment = deploymentOf(rendered);

    expect(env.A2A_API_KEYS).toBeUndefined();
    expect(env.WORKED_EXAMPLES_URL).toBeUndefined();
    expect(deployment).toMatch(/name: A2A_API_KEYS\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "azimuth-ai-a2a"\n\s+key: "api-keys"/);
    expect(deployment).toMatch(/name: WORKED_EXAMPLES_URL\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "azimuth-ai-examples"\n\s+key: "url"/);
  });

  it('should refuse to enable A2A without the public URL of the endpoint', () => {
    expect(renderFails([...ENV, '--set', 'a2a.enabled=true'])).toContain('a2a.publicUrl is required');
    expect(configMapData(render([...ENV, '--set', 'a2a.enabled=true,a2a.publicUrl=https://azimuth.example.test/a2a'])).A2A_ENABLED).toBe('true');
  });

  it('should refuse to render without db.host, unless db.secret.hostKey reads the host from the Secret', () => {
    const fromSecret = render(['--set', 'db.secret.hostKey=host']);

    expect(renderFails([])).toContain('db.host is required (or set db.secret.hostKey to read it from the Secret)');
    expect(configMapData(fromSecret).DB_HOST).toBeUndefined();
    expect(deploymentOf(fromSecret)).toMatch(/name: DB_HOST\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "azimuth-ai-db"\n\s+key: "host"/);
  });

  it('should render with every chart-testing values file, which the Helm lint check lints and installs the chart with', () => {
    const ciDir = path.join(CHART, 'ci');
    const files = readdirSync(ciDir).filter((file) => file.endsWith('-values.yaml'));

    const withoutHost = files.filter((file) => (configMapData(render(['-f', path.join(ciDir, file)])).DB_HOST ?? '') === '');

    expect(files).not.toHaveLength(0);
    expect(withoutHost).toEqual([]);
  });

  it('should give the Route the chart labels and route.labels, so a router that selects by label can admit it', () => {
    const routeOf = (rendered: string): string => rendered.split(/^---$/m).find((part) => /^kind: Route$/m.test(part)) ?? '';
    const route = routeOf(render(ENV));
    const labelled = routeOf(render([...ENV, '--set', 'route.labels.router=public']));

    expect(route).toMatch(/^ {2}labels:\n {4}helm\.sh\/chart: /m);
    expect(route).toMatch(/^ {4}app\.kubernetes\.io\/name: azimuth-ai$/m);
    expect(route).toMatch(/^ {4}mapcolonies\.io\/environment: development$/m);
    expect(route).not.toMatch(/^ {4}router: /m);
    expect(labelled).toMatch(/^ {4}app\.kubernetes\.io\/name: azimuth-ai$/m);
    expect(labelled).toMatch(/^ {4}router: public$/m);
  });

  it('should keep A2A off and render no Worked examples by default', () => {
    const env = configMapData(render(ENV));

    expect(env.A2A_ENABLED).toBe('false');
    expect(env.WORKED_EXAMPLES_URL).toBeUndefined();
  });

  it('should read the Corpus from a URL when no ConfigMap is named', () => {
    const rendered = render([...ENV, '--set', 'corpus.configMap.name=', '--set', 'corpus.url=https://mapcolonies.github.io/developer-portal/azimuth-corpus.json']);

    expect(configMapData(rendered).CORPUS_URL).toBe('https://mapcolonies.github.io/developer-portal/azimuth-corpus.json');
    expect(deploymentOf(rendered)).not.toContain('name: corpus');
  });

  it('should refuse a Corpus from both a URL and a ConfigMap', () => {
    expect(renderFails([...ENV, '--set', 'corpus.url=https://example.test/c.json'])).toContain('mutually exclusive');
  });

  describe('llmCache', () => {
    it('should be off unless a development environment turns it on, and never in production', () => {
      expect(configMapData(render(ENV)).LLM_CACHE_ENABLED).toBe('false');
      expect(configMapData(render([...ENV, '--set', 'llmCache.enabled=true', '--set', 'llmCache.dir=/cache'])).LLM_CACHE_ENABLED).toBe('true');
      expect(renderFails([...ENV, '--set', 'llmCache.enabled=true', '--set', 'mclabels.environment=production'])).toContain('development only');
    });

    it('should be refused in production set through the global of an umbrella chart too', () => {
      // the mclabels subchart resolves the environment from mclabels.environment, else global.mclabels.environment
      // (the environment values file sets mclabels.environment itself, which wins in the subchart too, so this uses the default values)
      expect(renderFails(['--set', 'db.host=h', '--set', 'global.mclabels.environment=production', '--set', 'llmCache.enabled=true'])).toContain(
        'development only'
      );
    });
  });

  describe('fake LLM sidecar (demo only)', () => {
    it('should be off by default', () => {
      expect(render(ENV)).not.toContain('fake-llm');
    });

    it('should run scripts/fake-llm of the same image and point the engine at it', () => {
      const rendered = render([...ENV, ...DEMO]);
      const env = configMapData(rendered);
      const deployment = deploymentOf(rendered);

      expect(env).toMatchObject({ LLM_BASE_URL: 'http://127.0.0.1:8090/v1', LLM_MODEL: 'fake-model' });
      expect(env.LLM_FALLBACK_MODELS).toBeUndefined();
      expect(deployment).toContain('- name: fake-llm');
      expect(deployment.match(/image: registry\.example\.test\/infra\/azimuth-ai:v0\.1\.0/g)).toHaveLength(2);
      expect(deployment).toContain('"scripts/fake-llm/server.mts"');
      expect(deployment).toMatch(/name: HOST\n\s+value: "127\.0\.0\.1"/);
      expect(deployment).toContain('azimuth-ai.mapcolonies.io/demo-only');
      expect(deployment).toMatch(/name: LLM_API_KEY\n\s+value: "fake-llm-key"/);
    });

    it('should refuse real LLM settings next to it, and production', () => {
      expect(renderFails([...ENV, '--set', 'fakeLlm.enabled=true'])).toContain('leave llm.baseUrl');
      expect(renderFails([...ENV, ...DEMO, '--set', 'mclabels.environment=production'])).toContain('demo only');
      expect(renderFails([...DEMO, '--set', 'db.host=h', '--set', 'global.mclabels.environment=production'])).toContain('demo only');
    });
  });
});
