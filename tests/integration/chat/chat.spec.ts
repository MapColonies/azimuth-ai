import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { Application } from 'express';
import type { DependencyContainer } from 'tsyringe';
import { initConfig } from '@common/config';
import { SERVICES } from '@common/constants';
import type { AppMetrics } from '@common/metrics';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import { NOT_COVERED_MESSAGE } from '@src/answering/prompt';
import { HashingEmbedder, InMemoryCorpusFetcher, loadFixtureCorpus } from '../../helpers/fakes';
import { parseSse, type ParsedSseEvent } from '../../helpers/sse';
import { createMigratedSchema, type TestSchema } from '../helpers/db';
import { buildEngine, startFakeLlm, type FakeLlm } from '../helpers/engine';

const PORTAL = 'https://portal.test/developer-portal';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface SourceData {
  id: number;
  title: string;
  section?: string;
  url: string;
  kind: string;
}

function textOf(events: ParsedSseEvent[]): string {
  return events
    .filter((event) => event.event === 'text')
    .map((event) => (event.data as { delta: string }).delta)
    .join('');
}

async function postChat(app: Application, body: unknown): Promise<{ status: number; type: string; events: ParsedSseEvent[]; body: unknown }> {
  const response = await request(app).post('/v1/chat').set('Content-Type', 'application/json').send(JSON.stringify(body));
  const isStream = response.type === 'text/event-stream';
  return { status: response.status, type: response.type, events: isStream ? parseSse(response.text) : [], body: response.body as unknown };
}

describe('chat', function () {
  let schema: TestSchema;
  let llm: FakeLlm;
  let app: Application;
  let container: DependencyContainer;

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('chat_test');
    llm = await startFakeLlm();
    ({ app, container } = await buildEngine({
      pool: schema.pool,
      fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
      embedder: new HashingEmbedder(),
      chatModel: llm.chatModel(),
    }));
  });

  afterAll(async function () {
    await llm.close();
    await schema.drop();
  });

  describe('before the first ingestion', function () {
    it('should answer 503 not_ready as JSON', async function () {
      const response = await postChat(app, { message: 'How do I get heights?' });

      expect(response.status).toBe(httpStatusCodes.SERVICE_UNAVAILABLE);
      expect(response.body).toEqual({ code: 'not_ready', message: expect.any(String) as string });
    });

    it('should report no corpus in the health', async function () {
      const response = await request(app).get('/health');

      expect(response.body).toMatchObject({ corpus: { version: null, chunks: 0 } });
    });
  });

  describe('with the corpus ingested', function () {
    beforeAll(async function () {
      const result = await container.resolve(CorpusIngestionService).ingest();
      if (result.status !== 'ingested') {
        throw new Error(`the fixture corpus was not ingested: ${result.status}`);
      }
    });

    it('should report the corpus version and chunk count in the health', async function () {
      const response = await request(app).get('/health');

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.body).toMatchObject({ status: 'ok', corpus: { version: 'fixture-v1', chunks: 6 } });
      expect(response).toSatisfyApiSpec();
    });

    it('should answer 503 not_ready, not 500 or wrong answers, on a replica whose embedding model differs from the ingestion', async function () {
      // a rolling deploy that changes the model: the other replicas share the database the old model ingested
      for (const embedder of [new HashingEmbedder('test/other-model', 32), new HashingEmbedder('test/other-model')]) {
        const other = await buildEngine({
          pool: schema.pool,
          fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
          embedder,
          chatModel: llm.chatModel(),
        });

        const response = await postChat(other.app, { message: 'How do I find the bounding box of a raster layer in the catalog?' });

        expect(response.status).toBe(httpStatusCodes.SERVICE_UNAVAILABLE);
        expect(response.body).toEqual({ code: 'not_ready', message: expect.any(String) as string });
      }
    });

    it('should stream sources, text and done with citations on the configured portal URL', async function () {
      const completionsBefore = llm.stats.completions;

      const response = await postChat(app, { message: 'How do I find the bounding box of a raster layer in the catalog?' });

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.type).toBe('text/event-stream');

      const names = response.events.map((event) => event.event);

      expect(names[0]).toBe('sources');
      expect(names.at(-1)).toBe('done');
      expect(names.slice(1, -1).every((name) => name === 'text')).toBe(true);
      expect(names.length).toBeGreaterThan(3);

      const sources = response.events[0]?.data as { conversationId: string; messageId: string; sources: SourceData[] };

      expect(sources.conversationId).toMatch(UUID);
      expect(sources.messageId).toMatch(UUID);
      expect(sources.sources[0]).toEqual({
        id: 1,
        title: 'Catalog',
        section: 'Raster Catalog Service > Bounding box of a layer',
        url: `${PORTAL}/docs/MapColonies/Raster/services/catalog/raster-catalog-service#bounding-box`,
        kind: 'page',
      });

      sources.sources.forEach((source, index) => {
        expect(source.id).toBe(index + 1);
        expect(source.url.startsWith(`${PORTAL}/docs/`)).toBe(true);
      });

      expect(textOf(response.events)).toBe(
        'According to the documentation: The bounding box of a raster layer is the ows:BoundingBox element of its record. ' +
          'Query the catalog with a CSW GetRecords request and read the bounding box of the layer from the response. [1]'
      );
      expect(response.events.at(-1)?.data).toEqual({
        conversationId: sources.conversationId,
        messageId: sources.messageId,
        citations: [sources.sources[0]],
        outcome: 'answered',
      });
      expect(llm.stats.completions).toBe(completionsBefore + 1);
    });

    it('should cite OpenAPI operations at the API reference page', async function () {
      const response = await postChat(app, { message: 'pointsHeight operation positions request body productType' });

      const sources = (response.events[0]?.data as { sources: SourceData[] }).sources;

      expect(sources).toContainEqual(
        expect.objectContaining({ title: 'dem-heights (OpenAPI)', url: `${PORTAL}/docs/MapColonies/dem/services/elevation/api`, kind: 'openapi' })
      );
    });

    it('should echo the conversationId of an earlier answer', async function () {
      const first = await postChat(app, { message: 'How do I send positions to the elevation points request?' });
      const { conversationId } = first.events[0]?.data as { conversationId: string };

      const response = await postChat(app, { message: 'How do I send positions to the elevation points request?', conversationId });

      expect(response.events[0]?.data).toMatchObject({ conversationId });
      expect(response.events.at(-1)?.data).toMatchObject({ conversationId, outcome: 'answered' });
    });

    it('should answer not_covered without calling the LLM when nothing is relevant', async function () {
      const completionsBefore = llm.stats.completions;

      const response = await postChat(app, { message: 'banana bread recipe' });

      expect(response.events).toEqual([
        { event: 'sources', data: expect.objectContaining({ sources: [] }) as unknown },
        { event: 'text', data: { delta: NOT_COVERED_MESSAGE } },
        { event: 'done', data: expect.objectContaining({ citations: [], outcome: 'not_covered' }) as unknown },
      ]);
      expect(llm.stats.completions).toBe(completionsBefore);
    });

    it('should turn the model not-covered sentinel into not_covered and never show it', async function () {
      const response = await postChat(app, { message: 'raster layer bounding box fake:not-covered' });

      expect(response.events.map((event) => event.event)).toEqual(['sources', 'text', 'done']);
      expect(textOf(response.events)).toBe(NOT_COVERED_MESSAGE);
      expect(response.events.at(-1)?.data).toMatchObject({ citations: [], outcome: 'not_covered' });
    });

    it('should not echo a pasted credential to the LLM', async function () {
      const response = await postChat(app, { message: 'raster layer bounding box ?token=abc123secret' });

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(JSON.stringify(response.events)).not.toContain('abc123secret');
    });
  });

  describe('LLM failures', function () {
    let failingApp: Application;
    let fallbackApp: Application;

    beforeAll(async function () {
      const shared = { pool: schema.pool, fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()), embedder: new HashingEmbedder() };
      ({ app: failingApp } = await buildEngine({ ...shared, chatModel: llm.chatModel({ model: 'fake-500', fallbackModels: ['fake-429'] }) }));
      ({ app: fallbackApp } = await buildEngine({ ...shared, chatModel: llm.chatModel({ model: 'fake-429', fallbackModels: ['fake-model'] }) }));
    });

    it('should end the stream with an llm_unavailable error event when every model fails', async function () {
      const response = await postChat(failingApp, { message: 'How do I find the bounding box of a raster layer?' });

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.events.map((event) => event.event)).toEqual(['sources', 'error']);
      expect(response.events[1]?.data).toEqual({ code: 'llm_unavailable', message: expect.any(String) as string });
    });

    it('should fall back to the next model on 429', async function () {
      const response = await postChat(fallbackApp, { message: 'How do I find the bounding box of a raster layer?' });

      expect(response.events.at(-1)?.data).toMatchObject({ outcome: 'answered' });
    });
  });

  describe('request validation', function () {
    it.each([
      ['no message', {}],
      ['an empty message', { message: '' }],
      ['a message that is not a string', { message: 42 }],
      ['an invalid conversationId', { message: 'q', conversationId: 'not-a-uuid' }],
      ['an unknown property', { message: 'q', extra: true }],
    ])('should answer 400 invalid_request for %s', async function (_, body) {
      const response = await postChat(app, body);

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ code: 'invalid_request', message: expect.any(String) as string });
    });

    it('should answer 400 invalid_request for malformed JSON', async function () {
      const response = await request(app).post('/v1/chat').set('Content-Type', 'application/json').send('{"message": ');

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toMatchObject({ code: 'invalid_request' });
    });

    it('should answer 400 invalid_request for a body that is not JSON', async function () {
      const response = await request(app).post('/v1/chat').set('Content-Type', 'text/plain').send('How?');

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toMatchObject({ code: 'invalid_request' });
    });
  });

  describe('CORS', function () {
    it('should answer a preflight from the allowed origin', async function () {
      const response = await request(app)
        .options('/v1/chat')
        .set('Origin', 'https://portal.test')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type');

      expect(response.status).toBe(httpStatusCodes.NO_CONTENT);
      expect(response.headers).toMatchObject({
        'access-control-allow-origin': 'https://portal.test',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'Content-Type',
        vary: 'Origin',
      });
    });

    it('should not allow other origins', async function () {
      const preflight = await request(app).options('/v1/chat').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
      const post = await request(app).post('/v1/chat').set('Origin', 'https://evil.example').send({});

      expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
      expect(post.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('should put the CORS headers on streams and on JSON errors', async function () {
      const stream = await request(app).post('/v1/chat').set('Origin', 'https://portal.test').send({ message: 'raster layer bounding box' });
      const error = await request(app).post('/v1/chat').set('Origin', 'https://portal.test').send({});

      expect(stream.headers['access-control-allow-origin']).toBe('https://portal.test');
      expect(error.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(error.headers['access-control-allow-origin']).toBe('https://portal.test');
    });
  });

  describe('streaming over a real connection', function () {
    let slowLlm: FakeLlm;
    let server: Server;
    let baseUrl: string;
    let slowContainer: DependencyContainer;

    beforeAll(async function () {
      slowLlm = await startFakeLlm(50);
      const { app: slowApp, container: builtContainer } = await buildEngine({
        pool: schema.pool,
        fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
        embedder: new HashingEmbedder(),
        chatModel: slowLlm.chatModel(),
      });
      slowContainer = builtContainer;

      server = createServer(slowApp);
      await new Promise<void>((resolve) => server.listen(0, resolve));
      baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async function () {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await slowLlm.close();
    });

    async function openStream(signal?: AbortSignal): Promise<ReadableStreamDefaultReader<Uint8Array>> {
      const response = await fetch(`${baseUrl}/v1/chat`, {
        method: 'POST',
        // the client accepts compression: the stream must still not be compressed
        headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip, deflate, br' },
        body: JSON.stringify({ message: 'How do I find the bounding box of a raster layer?' }),
        signal,
      });

      expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
      expect(response.headers.get('content-encoding')).toBeNull();

      return (response.body as ReadableStream<Uint8Array>).getReader();
    }

    it('should deliver events incrementally, uncompressed', async function () {
      const reader = await openStream();
      const decoder = new TextDecoder();
      const arrivals: { at: number; text: string }[] = [];
      const startedAt = performance.now();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        arrivals.push({ at: performance.now() - startedAt, text: decoder.decode(value) });
      }

      const all = arrivals.map((arrival) => arrival.text).join('');

      expect(parseSse(all).at(-1)?.event).toBe('done');

      // the first text event arrives long before the answer is complete (50 ms per token)
      const firstText = arrivals.find((arrival) => arrival.text.includes('event: text'));
      const last = arrivals.at(-1);

      expect(arrivals.length).toBeGreaterThan(5);
      expect((last?.at ?? 0) - (firstText?.at ?? 0)).toBeGreaterThan(500);
    });

    it('should abort the LLM call when the client disconnects', async function () {
      const controller = new AbortController();
      const reader = await openStream(controller.signal);
      const decoder = new TextDecoder();
      let received = '';
      while (!received.includes('event: text')) {
        const { value } = await reader.read();
        received += decoder.decode(value);
      }

      controller.abort();

      await expect.poll(() => slowLlm.stats.aborted, { timeout: 3000 }).toBe(1);

      // the cut-off answer is counted as aborted, never as answered
      const metrics = slowContainer.resolve<AppMetrics>(SERVICES.APP_METRICS);

      await expect
        .poll(async () => (await metrics.questions.get()).values.map((value) => [value.labels.outcome, value.value]), { timeout: 3000 })
        .toContainEqual(['aborted', 1]);
      expect((await metrics.questions.get()).values.find((value) => value.labels.outcome === 'answered')?.value).toBe(1);
    });

    it('should end with an llm_unavailable error event when the timeout cuts the answer off', async function () {
      const { app: timeoutApp } = await buildEngine({
        pool: schema.pool,
        fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
        embedder: new HashingEmbedder(),
        // long enough for more words than the output guard holds back
        chatModel: slowLlm.chatModel({ timeoutMs: 1000, fallbackModels: [] }),
      });

      const response = await postChat(timeoutApp, { message: 'How do I find the bounding box of a raster layer?' });
      const names = response.events.map((event) => event.event);

      expect(names[0]).toBe('sources');
      expect(names).toContain('text');
      expect(names).not.toContain('done');
      expect(response.events.at(-1)).toEqual({ event: 'error', data: { code: 'llm_unavailable', message: expect.any(String) as string } });
    });
  });
});
