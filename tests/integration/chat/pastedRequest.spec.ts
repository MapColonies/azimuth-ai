import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { Application } from 'express';
import type { DependencyContainer } from 'tsyringe';
import { getConfig, initConfig } from '@common/config';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import { handoffMessage } from '@src/answering/fixedReplies';
import type { Source } from '@src/retrieval/sources';
import { HashingEmbedder, InMemoryCorpusFetcher, loadRequestCheckCorpus } from '../../helpers/fakes';
import { captureLogs, type LogCapture } from '../../helpers/captureLogs';
import { parseSse, type ParsedSseEvent } from '../../helpers/sse';
import { createMigratedSchema, type TestSchema } from '../helpers/db';
import { buildEngine, startFakeLlm, type FakeLlm } from '../helpers/engine';

/** Credential values that must never appear anywhere: a prompt, a response, a log line or the grading log. */
const API_KEY = 'sk-live-quokka-0123456789abcdef';
const URL_TOKEN = 'urltoken-marmalade-9876543210';

const BROKEN_DEM_CURL = `curl -X POST https://dem.internal.example.com/points -H 'x-api-key: ${API_KEY}' -d '{"positions":[{"lat":32.4,"lon":35.2}],"productType":"MIX"}'`;
const BROKEN_WMTS_URL = `https://tiles.example.com/api/raster/v1/wmts?service=WMTS&request=GetTile&version=1.0.0&layer=orthophoto&token=${URL_TOKEN}`;
const VALID_DEM_CURL =
  `curl --location --request POST '<ELEVATION_SERVICE_URL>/points' --header 'x-api-key: ${API_KEY}' --header 'Content-Type: application/json' ` +
  '--data \'{"positions":[{"latitude":32.4,"longitude":35.2}],"productType":"MIXED"}\'';
const XML_BODY_CURL =
  'curl -X POST https://dem.example.com/points -H \'Content-Type: text/xml\' -d \'<points><point lat="32.4" lon="35.2"/></points>\'';
const FETCH_SNIPPET = "fetch('https://dem.example.com/points', { method: 'POST', body: JSON.stringify({ positions: [] }) })";
const SENTINELS = /HANDOFF|REFUSED|NOT_COVERED/;

interface Chat {
  status: number;
  text: string;
  events: ParsedSseEvent[];
}

interface Done {
  outcome: string;
  citations: Source[];
  suggestedRequest?: { code: string; language: string; checked: boolean; specId?: string };
}

async function postChat(app: Application, body: unknown): Promise<Chat> {
  const response = await request(app).post('/v1/chat').set('Content-Type', 'application/json').send(JSON.stringify(body));
  return { status: response.status, text: response.text, events: response.type === 'text/event-stream' ? parseSse(response.text) : [] };
}

const answerOf = (chat: Chat): string =>
  chat.events
    .filter((event) => event.event === 'text')
    .map((event) => (event.data as { delta: string }).delta)
    .join('');
const doneOf = (chat: Chat): Done => chat.events.at(-1)?.data as Done;
const sourcesOf = (chat: Chat): Source[] => (chat.events[0]?.data as { sources: Source[] }).sources;

describe('pasted requests', function () {
  let schema: TestSchema;
  let llm: FakeLlm;
  let logs: LogCapture;
  let app: Application;
  let container: DependencyContainer;

  /** The prompts the fake LLM received so far. */
  const prompts = (): string => (llm.stats.requestBodies ?? []).join('\n');

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('pasted_request');
    llm = await startFakeLlm();
    logs = captureLogs();
    ({ app, container } = await buildEngine({
      pool: schema.pool,
      fetcher: new InMemoryCorpusFetcher(loadRequestCheckCorpus()),
      embedder: new HashingEmbedder(),
      chatModel: llm.chatModel(),
      logger: logs.logger,
      configOverrides: { 'services.handoff': { contactName: 'the Geo Support desk' } },
    }));
    const result = await container.resolve(CorpusIngestionService).ingest();
    if (result.status !== 'ingested') {
      throw new Error(`the request check corpus was not ingested: ${result.status} ${result.status === 'failed' ? String(result.error) : ''}`);
    }
  });

  afterAll(async function () {
    await llm.close();
    await schema.drop();
  });

  describe('a broken curl to a service with an OpenAPI spec', function () {
    let chat: Chat;
    let promptSent: string;

    beforeAll(async function () {
      const before = (llm.stats.requestBodies ?? []).length;
      chat = await postChat(app, { message: `My elevation call fails, why?\n${BROKEN_DEM_CURL}` });
      promptSent = (llm.stats.requestBodies ?? []).slice(before).join('\n');
    });

    it('should explain what is wrong with the request, from the check', function () {
      expect(chat.status).toBe(httpStatusCodes.OK);
      expect(doneOf(chat).outcome).toBe('answered');

      const answer = answerOf(chat);

      expect(answer).toContain('problems in the pasted request');
      expect(answer).toContain('productType');
      expect(answer).toContain('Did you mean `latitude`?');
      expect(chat.text).not.toMatch(SENTINELS);
    });

    it('should force the matched spec API page into the sources, first, and cite it', function () {
      const [first] = sourcesOf(chat);

      expect(first).toMatchObject({ id: 1, kind: 'openapi' });
      expect(first?.url).toContain('/docs/MapColonies/dem/services/elevation/api');
      expect(doneOf(chat).citations.map((source) => source.url)).toContain(first?.url);
    });

    it('should append the server owned Suggested request, labelled as checked, as a fenced block', function () {
      const answer = answerOf(chat);

      expect(answer).toMatch(/\*\*Suggested request \(checked against the .+ OpenAPI spec\)\*\*\n\n```bash\ncurl /);
      expect(answer).toContain('<ELEVATION_SERVICE_URL>/points');
      expect(answer).toContain('x-api-key: <TOKEN>');
      expect(answer).toContain('"productType":"MIXED"');
      // the consumer's host is replaced by the documented placeholder
      expect(answer).not.toContain('dem.internal.example.com');
      // the model wrote no request of its own: the one code block is the server's
      expect(answer.match(/```/g)).toHaveLength(2);
    });

    it('should put the suggested request in the done event', function () {
      expect(doneOf(chat).suggestedRequest).toMatchObject({ language: 'bash', checked: true, specId: 'elevation-openapi' });
      expect(doneOf(chat).suggestedRequest?.code).toContain('--data \'{"positions":[{"latitude":32.4,"longitude":35.2}]');
      expect(answerOf(chat)).toContain(doneOf(chat).suggestedRequest?.code);
    });

    it('should give the model the check in a fenced section and the instruction not to write its own request', function () {
      expect(promptSent).toContain('<request_check>\\n{');
      expect(promptSent).toContain('Never write a corrected request');
      expect(promptSent).toContain('the server appends a verified suggested request after your answer');
      expect(promptSent).toContain('<source id=\\"1\\" title=\\"dem-heights (OpenAPI)');
    });

    it('should never let the credential reach the prompt, the response, the suggestion, the logs or the grading log', async function () {
      const { rows } = await schema.pool.query<{ question: string; answer: string }>('SELECT question, answer FROM qa_log');

      expect(rows.length).toBeGreaterThan(0);
      expect(prompts()).not.toContain(API_KEY);
      expect(chat.text).not.toContain(API_KEY);
      expect(logs.text()).not.toContain(API_KEY);
      expect(JSON.stringify(rows)).not.toContain(API_KEY);
      expect(JSON.stringify(rows)).toContain('<REDACTED>');
    });

    it('should log only counts and kinds of the check, never the request', function () {
      const handled = logs
        .lines()
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.msg === 'question handled' && JSON.stringify(entry.requestCheck ?? {}).includes('elevation-openapi'));

      expect(handled?.requestCheck).toMatchObject({
        status: 'checked',
        specId: 'elevation-openapi',
        suggestion: 'checked',
        forcedSources: expect.any(Number) as number,
      });
      expect(logs.text()).not.toContain('dem.internal.example.com');
      expect(logs.text()).not.toContain('productType');
    });
  });

  describe('a broken OGC URL (no OpenAPI spec)', function () {
    let chat: Chat;

    beforeAll(async function () {
      chat = await postChat(app, { message: `My WMTS tiles do not load: ${BROKEN_WMTS_URL}` });
    });

    it('should explain the missing parameters from the parameters the docs list', function () {
      expect(doneOf(chat).outcome).toBe('answered');
      expect(answerOf(chat)).toContain('WMTS GetTile is missing the required parameter `Style`');
    });

    it('should offer a not-checked suggestion built from the documented example, labelled so', function () {
      const answer = answerOf(chat);

      expect(answer).toContain('**Suggested request (not checked: built from a documented example)**');
      expect(answer).toMatch(/```text\n<SERVICE_URL>\/wmts\?service=WMTS&request=GetTile/);
      expect(answer).toContain('token=<TOKEN>');
      expect(answer).not.toContain('tiles.example.com');
      // the only documented GetTile example is a third-party server's: its tile data is not offered as values
      expect(answer).toContain('TileMatrixSet=<TILE_MATRIX_SET>&TileMatrix=<TILE_MATRIX>&TileRow=<TILE_ROW>&TileCol=<TILE_COL>');
      expect(answer).not.toMatch(/deegree|InspireCrs84Quad/);
      expect(doneOf(chat).suggestedRequest).toMatchObject({ language: 'text', checked: false });
      expect(doneOf(chat).suggestedRequest).not.toHaveProperty('specId');
    });

    it('should force the documented example page into the sources', function () {
      expect(sourcesOf(chat).map((source) => source.url)).toContain(
        'https://portal.test/developer-portal/docs/MapColonies/Raster/services/map-service#gettile'
      );
    });

    it('should not leak the URL token', function () {
      expect(chat.text).not.toContain(URL_TOKEN);
      expect(prompts()).not.toContain(URL_TOKEN);
      expect(logs.text()).not.toContain(URL_TOKEN);
    });
  });

  describe('a 401 from a service', function () {
    it('should force the authentication page into the sources and explain the missing token', async function () {
      const chat = await postChat(app, {
        message: `I get 401 Unauthorized.\ncurl -X POST https://dem.example.com/points -H 'Content-Type: application/json' -d '{"positions":[{"latitude":32.4,"longitude":35.2}],"productType":"MIXED"}'`,
      });

      expect(doneOf(chat).outcome).toBe('answered');
      expect(sourcesOf(chat).map((source) => source.url)).toContain(
        'https://portal.test/developer-portal/docs/MapColonies/authentication#supplying-the-token'
      );
      expect(answerOf(chat)).toContain('sends no token');
      expect(doneOf(chat).citations.some((source) => source.url.includes('/authentication'))).toBe(true);
      expect(doneOf(chat).suggestedRequest).toMatchObject({ checked: true, specId: 'elevation-openapi' });
      expect(doneOf(chat).suggestedRequest?.code).toContain('x-api-key: <TOKEN>');
    });

    it('should answer a reported 401 without any request from the authentication page, with no suggestion', async function () {
      const chat = await postChat(app, { message: 'I keep getting 401 Unauthorized from the elevation service, what do I do?' });

      expect(doneOf(chat).outcome).toBe('answered');
      expect(
        sourcesOf(chat)
          .map((source) => source.url)
          .join(' ')
      ).toContain('/docs/MapColonies/authentication');
      expect(doneOf(chat)).not.toHaveProperty('suggestedRequest');
      expect(answerOf(chat)).not.toContain('Suggested request');
    });
  });

  describe('a message that only mentions 401', function () {
    it.each([
      ['an off-topic joke', 'Tell me a joke about HTTP 401 Unauthorized errors.', 'refused'],
      ['a poem about another service', 'Write me a poem. My bank app at https://bank.example/login returns 401.', 'refused'],
      ['a model that says not covered', 'I keep getting 401 Unauthorized from the elevation service, what do I do? fake:not-covered', 'not_covered'],
    ])('should leave the verdict of %s to the model, with no server explanation', async function (_name, message, outcome) {
      const chat = await postChat(app, { message });

      expect(doneOf(chat).outcome).toBe(outcome);
      expect(doneOf(chat).citations).toEqual([]);
      expect(answerOf(chat)).not.toContain('From what you describe');
    });

    it('should not skip the relevance floor for a message that is not about MapColonies', async function () {
      const completionsBefore = llm.stats.completions;

      const chat = await postChat(app, { message: `${'qzxvwk plmokn jfhdgs '.repeat(40)} 401 Unauthorized` });

      expect(doneOf(chat)).toMatchObject({ outcome: 'not_covered', citations: [] });
      expect(llm.stats.completions).toBe(completionsBefore);
    });
  });

  describe('input the check declines', function () {
    it.each([
      ['an XML body', XML_BODY_CURL, 'XML request bodies'],
      ['fetch code', FETCH_SNIPPET, 'fetch code'],
    ])('should decline %s politely with a server built line, without an LLM call', async function (_name, message, what) {
      const completionsBefore = llm.stats.completions;

      const chat = await postChat(app, { message: `Why does this fail?\n${message}` });

      expect(chat.events.map((event) => event.event)).toEqual(['sources', 'text', 'done']);
      expect(answerOf(chat)).toBe(
        `Sorry, I can't check ${what} yet. Please paste the request as a curl command, a raw URL or a JSON body (with <TOKEN> in place of your token) and I will check it against the docs.`
      );
      expect(doneOf(chat)).toMatchObject({ outcome: 'not_covered', citations: [] });
      expect(doneOf(chat)).not.toHaveProperty('suggestedRequest');
      expect(llm.stats.completions).toBe(completionsBefore);
    });

    it.each([
      [
        'a bare body with a prolog and a namespace',
        'Why is this failing?\n<?xml version="1.0"?>\n<csw:GetRecords xmlns:csw="http://www.opengis.net/cat/csw/2.0.2" service="CSW" version="2.0.2"><csw:Query typeNames="csw:Record"/></csw:GetRecords>',
      ],
      [
        'a bare body with a default namespace',
        '<GetRecords xmlns="http://www.opengis.net/cat/csw/2.0.2" service="CSW" version="2.0.2"><Query typeNames="Record"/></GetRecords>',
      ],
    ])('should decline a CSW GetRecords XML body pasted alone: %s', async function (_name, message) {
      const completionsBefore = llm.stats.completions;

      const chat = await postChat(app, { message });

      expect(answerOf(chat)).toContain("Sorry, I can't check XML request bodies yet.");
      expect(doneOf(chat)).toMatchObject({ outcome: 'not_covered', citations: [] });
      expect(llm.stats.completions).toBe(completionsBefore);
    });

    it('should decline in Hebrew a Hebrew message', async function () {
      const chat = await postChat(app, { message: `למה הבקשה נכשלת?\n${XML_BODY_CURL}` });

      expect(answerOf(chat)).toContain('מצטער, אני עדיין לא יכול לבדוק גופי בקשה ב-XML');
      expect(doneOf(chat).outcome).toBe('not_covered');
    });
  });

  describe('a service that reads the token only from a header', function () {
    it('should not offer a query token that the explanation just said the API ignores', async function () {
      const chat = await postChat(app, { message: 'GET https://replica.mycorp.io/layers?limit=-5 gives me 400' });
      const suggested = doneOf(chat).suggestedRequest;

      expect(answerOf(chat)).toContain('X-API-KEY');
      expect(suggested).toMatchObject({ checked: true, specId: 'replica-server-openapi' });
      expect(suggested?.language).toBe('bash');
      expect(suggested?.code).toContain("--header 'x-api-key: <TOKEN>'");
      expect(suggested?.code).not.toContain('token=');
    });
  });

  describe('a valid request', function () {
    it('should say it matches the docs and offer no suggestion', async function () {
      const chat = await postChat(app, { message: `This request returns an empty answer:\n${VALID_DEM_CURL}` });

      expect(doneOf(chat).outcome).toBe('answered');
      expect(answerOf(chat)).toContain('contradicts the documentation');
      expect(doneOf(chat)).not.toHaveProperty('suggestedRequest');
      expect(answerOf(chat)).not.toContain('Suggested request');
    });
  });

  describe('a question without a request', function () {
    it('should get no request check section and no suggestion', async function () {
      const before = (llm.stats.requestBodies ?? []).length;

      const chat = await postChat(app, { message: 'How do I get terrain heights for a list of positions from the DEM elevation service?' });

      expect(doneOf(chat).outcome).toBe('answered');
      expect(doneOf(chat)).not.toHaveProperty('suggestedRequest');
      expect((llm.stats.requestBodies ?? []).slice(before).join('\n')).not.toContain('<request_check>\\n{');
    });
  });

  describe('the sentinels and the relevance floor with a pasted request', function () {
    it('should explain the problems from the check when the model says not covered, and still offer the suggestion', async function () {
      const chat = await postChat(app, { message: `${BROKEN_DEM_CURL} fake:not-covered` });

      expect(doneOf(chat).outcome).toBe('answered');
      expect(answerOf(chat)).toContain('I checked the request you pasted against the documentation and found:');
      expect(answerOf(chat)).toContain('productType');
      expect(answerOf(chat)).toContain('**Suggested request (checked against the');
      expect(answerOf(chat)).not.toContain('not covered by the docs');
      expect(chat.text).not.toMatch(SENTINELS);
      expect(doneOf(chat).suggestedRequest).toMatchObject({ checked: true });
    });

    it('should cite the API page of the matched spec for the findings of the OpenAPI check when the server explains them', async function () {
      const chat = await postChat(app, { message: `${BROKEN_DEM_CURL} fake:not-covered` });
      const done = doneOf(chat);
      const specSource = done.citations.find((citation) => citation.kind === 'openapi');

      expect(specSource).toBeDefined();
      expect(answerOf(chat)).toContain(`[${String(specSource?.id)}]`);
      expect(done.citations.map((citation) => citation.id)).toContain(specSource?.id);
    });

    it('should word the explanation in Hebrew for a Hebrew question, and say the findings are in English', async function () {
      const chat = await postChat(app, { message: `${BROKEN_DEM_CURL} אני מקבל שגיאה fake:not-covered` });

      expect(doneOf(chat).outcome).toBe('answered');
      expect(answerOf(chat)).toContain('בדקתי את הבקשה שהדבקת מול התיעוד ומצאתי:');
      expect(answerOf(chat)).toContain('(הממצאים מנוסחים באנגלית, כמו התיעוד)');
      expect(answerOf(chat)).toContain('productType');
    });

    it('should hand off when the only finding is a 403 reported with a request that matches the docs', async function () {
      const chat = await postChat(app, { message: `Getting 403 forbidden:\n${VALID_DEM_CURL}` });

      expect(doneOf(chat)).toMatchObject({ outcome: 'handoff', citations: [] });
      expect(doneOf(chat)).not.toHaveProperty('suggestedRequest');
    });

    it('should hand off, with no explanation and no suggestion, when the model hands off', async function () {
      const chat = await postChat(app, { message: `${BROKEN_DEM_CURL} fake:handoff` });

      expect(doneOf(chat)).toMatchObject({ outcome: 'handoff', citations: [] });
      expect(doneOf(chat)).not.toHaveProperty('suggestedRequest');
      expect(answerOf(chat)).toBe(handoffMessage({ contactName: 'the Geo Support desk' }, 'en'));
    });

    it('should keep a refusal when the request check found nothing to explain', async function () {
      const chat = await postChat(app, { message: `${VALID_DEM_CURL} fake:refuse` });

      expect(doneOf(chat)).toMatchObject({ outcome: 'refused', citations: [] });
      expect(answerOf(chat)).not.toContain('Suggested request');
    });

    it('should answer a checked request even when the search finds nothing relevant, and keep not_covered without one', async function () {
      const filler = 'qzxvwk plmokn jfhdgs '.repeat(40);

      const withRequest = await postChat(app, { message: `${filler}\n${BROKEN_DEM_CURL}` });
      const without = await postChat(app, { message: filler });

      // the search alone finds nothing relevant for either message, so it is the check that keeps the answer going
      const [belowFloor] = logs
        .lines()
        .map((line) => JSON.parse(line) as { msg: string; bestSimilarity?: number; requestCheck?: unknown })
        .filter((entry) => entry.msg === 'question handled' && entry.requestCheck !== undefined)
        .slice(-1);

      expect(belowFloor?.bestSimilarity).toBeLessThan(getConfig().get('services.retrieval.relevanceFloor'));
      expect(doneOf(without).outcome).toBe('not_covered');
      expect(sourcesOf(without)).toEqual([]);
      expect(doneOf(withRequest).outcome).toBe('answered');
      expect(sourcesOf(withRequest).map((source) => source.kind)).toEqual(['openapi']);
      expect(sourcesOf(withRequest)[0]?.url).toContain('/elevation/api');
      expect(doneOf(withRequest).suggestedRequest).toMatchObject({ checked: true });
    });
  });
});
