import { describe, beforeAll, afterAll, afterEach, it, expect, vi } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { Application } from 'express';
import type { DependencyContainer } from 'tsyringe';
import { initConfig } from '@common/config';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import { HybridRetriever } from '@src/retrieval/hybridRetriever';
import { REWRITE_PROMPT_VERSION } from '@src/answering/rewrite';
import { HashingEmbedder, InMemoryCorpusFetcher, loadFixtureCorpus } from '../../helpers/fakes';
import { parseSse, type ParsedSseEvent } from '../../helpers/sse';
import { createMigratedSchema, type TestSchema } from '../helpers/db';
import { buildEngine, startFakeLlm, type FakeLlm } from '../helpers/engine';

const RASTER_QUESTION = 'How do I find the bounding box of a raster layer in the catalog?';
const DEM_QUERY = 'How do I get the terrain heights of positions from the DEM elevation service?';
const HEBREW_DEM_QUESTION = 'איך מקבלים גבהים משירות הגבהים של DEM?';
// what the fake LLM rewrites the Hebrew question to: its English equivalent
const ENGLISH_DEM_QUESTION = 'How do I get terrain heights of positions from the DEM elevation service?';
const HEBREW_RASTER_QUESTION = 'איך מוצאים את תיבת הגבול של שכבת רסטר בקטלוג?';

interface Chat {
  status: number;
  events: ParsedSseEvent[];
  body: unknown;
}

interface SourceData {
  id: number;
  title: string;
  url: string;
}

interface WireMessage {
  role: string;
  content: string;
}

async function postChat(app: Application, body: unknown): Promise<Chat> {
  const response = await request(app).post('/v1/chat').set('Content-Type', 'application/json').send(JSON.stringify(body));
  const isStream = response.type === 'text/event-stream';
  return { status: response.status, events: isStream ? parseSse(response.text) : [], body: response.body as unknown };
}

const conversationIdOf = (chat: Chat): string => (chat.events[0]?.data as { conversationId: string }).conversationId;
const sourcesOf = (chat: Chat): SourceData[] => (chat.events[0]?.data as { sources: SourceData[] }).sources;
const textOf = (chat: Chat): string =>
  chat.events
    .filter((event) => event.event === 'text')
    .map((event) => (event.data as { delta: string }).delta)
    .join('');

describe('conversations', function () {
  let schema: TestSchema;
  let llm: FakeLlm;
  let app: Application;
  let container: DependencyContainer;

  /** The requests the engine sent to the LLM so far, as [kind, messages]. */
  function llmRequests(): { kind: 'rewrite' | 'answer'; messages: WireMessage[] }[] {
    return llm.stats.requestBodies!.map((raw) => {
      const { messages } = JSON.parse(raw) as { messages: WireMessage[] };
      return { kind: messages[0]?.content.includes('search query rewriter') === true ? 'rewrite' : 'answer', messages };
    });
  }

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('conversations_chat');
    llm = await startFakeLlm();
    ({ app, container } = await buildEngine({
      pool: schema.pool,
      fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
      embedder: new HashingEmbedder(),
      chatModel: llm.chatModel(),
    }));
    const result = await container.resolve(CorpusIngestionService).ingest();
    if (result.status !== 'ingested') {
      throw new Error(`the fixture corpus was not ingested: ${result.status}`);
    }
  });

  afterEach(function () {
    vi.restoreAllMocks();
  });

  afterAll(async function () {
    await llm.close();
    await schema.drop();
  });

  describe('the conversation id', function () {
    it('should be issued by the server and stored, and the turn kept as redacted history', async function () {
      const chat = await postChat(app, { message: `${RASTER_QUESTION} ?token=abc123secretvalue` });

      const { rows: conversations } = await schema.pool.query<{ id: string }>('SELECT id FROM conversations');
      const { rows: messages } = await schema.pool.query<{ role: string; content: string; messageId: string }>(
        'SELECT role, content, message_id AS "messageId" FROM messages ORDER BY id'
      );

      expect(conversations.map((row) => row.id)).toContain(conversationIdOf(chat));
      expect(messages.map((row) => row.role)).toEqual(['user', 'assistant']);
      expect(messages[0]?.content).toBe(`${RASTER_QUESTION} ?token=<REDACTED>`);
      expect(messages[1]?.content).toContain('[1]');
      expect(JSON.stringify(messages)).not.toContain('abc123secretvalue');
      expect(messages[0]?.messageId).toBe((chat.events.at(-1)?.data as { messageId: string }).messageId);
    });

    it('should be rejected with 404 conversation_not_found, before the stream, when unknown', async function () {
      const completions = llm.stats.completions;

      const response = await request(app)
        .post('/v1/chat')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ message: 'and for DEM?', conversationId: '0b6f1a52-8a36-4c39-9f5f-6c1c2f7a0d3e' }));

      expect(response.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(response.type).toBe('application/json');
      expect(response.body).toEqual({ code: 'conversation_not_found', message: expect.any(String) as string });
      expect(response).toSatisfyApiSpec();
      expect(llm.stats.completions).toBe(completions);
    });

    it('should be rejected with 404 once the conversation expired (24 hours after its last activity), and not before', async function () {
      const chat = await postChat(app, { message: RASTER_QUESTION });
      const conversationId = conversationIdOf(chat);

      await schema.pool.query("UPDATE conversations SET last_activity_at = now() - interval '23 hours 50 minutes' WHERE id = $1", [conversationId]);
      const stillAlive = await postChat(app, { message: 'and for DEM?', conversationId });

      expect(stillAlive.status).toBe(httpStatusCodes.OK);

      await schema.pool.query("UPDATE conversations SET last_activity_at = now() - interval '24 hours 10 minutes' WHERE id = $1", [conversationId]);
      const expired = await postChat(app, { message: 'and for DEM?', conversationId });

      expect(expired.status).toBe(httpStatusCodes.NOT_FOUND);
      expect(expired.body).toMatchObject({ code: 'conversation_not_found' });
    });
  });

  describe('a follow-up', function () {
    it('should search the rewritten query, answer the message with the earlier turn as context, and count both calls', async function () {
      const retrieve = vi.spyOn(HybridRetriever.prototype, 'retrieve');
      const first = await postChat(app, { message: RASTER_QUESTION });
      const conversationId = conversationIdOf(first);
      const requestsBefore = llmRequests().length;

      const followUp = await postChat(app, { message: 'and for DEM?', conversationId });

      expect(followUp.status).toBe(httpStatusCodes.OK);
      expect(followUp.events[0]?.data).toMatchObject({ conversationId });
      // the first question was searched as it is, the follow-up through the rewrite
      expect(retrieve.mock.calls.map(([, query]) => query)).toEqual([RASTER_QUESTION, DEM_QUERY]);
      expect(sourcesOf(first)[0]?.title).toBe('Catalog');
      expect(sourcesOf(followUp)[0]?.title).toBe('Elevation');
      expect(followUp.events.at(-1)?.data).toMatchObject({ conversationId, outcome: 'answered' });

      const requests = llmRequests().slice(requestsBefore);

      expect(requests.map((entry) => entry.kind)).toEqual(['rewrite', 'answer']);
      expect(requests[0]?.messages[1]?.content).toContain(`<history>\n- ${RASTER_QUESTION}\n</history>`);
      expect(requests[0]?.messages[1]?.content).toContain('<message>\nand for DEM?\n</message>');

      // the answer prompt carries the message and the earlier turn, never the rewritten query
      const answerPrompt = requests[1]?.messages[1]?.content ?? '';

      expect(answerPrompt).toContain('<question>\nand for DEM?\n</question>');
      expect(answerPrompt).toContain(`User: ${RASTER_QUESTION}\nAssistant: According to the documentation:`);
      expect(answerPrompt).not.toContain(DEM_QUERY);

      const { rows } = await schema.pool.query<{ searchQuery: string | null; rewritePromptVersion: string | null }>(
        'SELECT search_query AS "searchQuery", rewrite_prompt_version AS "rewritePromptVersion" FROM qa_log WHERE conversation_id = $1 ORDER BY id',
        [conversationId]
      );

      expect(rows).toEqual([
        { searchQuery: null, rewritePromptVersion: null },
        { searchQuery: DEM_QUERY, rewritePromptVersion: REWRITE_PROMPT_VERSION },
      ]);
    });

    it('should send the LLM only the last 3 turns, however long the conversation is', async function () {
      const first = await postChat(app, { message: RASTER_QUESTION });
      const conversationId = conversationIdOf(first);
      for (const step of [1, 2, 3, 4]) {
        const turn = await postChat(app, { message: `and for DEM? step${step}`, conversationId });

        expect(turn.status).toBe(httpStatusCodes.OK);
      }
      const requestsBefore = llmRequests().length;

      await postChat(app, { message: 'and for DEM? step5', conversationId });

      const answerPrompt = llmRequests()
        .slice(requestsBefore)
        .find((entry) => entry.kind === 'answer')?.messages[1]?.content;
      const rewritePrompt = llmRequests()
        .slice(requestsBefore)
        .find((entry) => entry.kind === 'rewrite')?.messages[1]?.content;

      // 5 turns so far, the 3 latest before the new message: steps 2, 3 and 4
      expect(answerPrompt?.match(/<turn>/g)).toHaveLength(3);
      expect(answerPrompt).toContain('User: and for DEM? step2');
      expect(answerPrompt).toContain('User: and for DEM? step4');
      expect(answerPrompt).not.toContain('step1');
      expect(answerPrompt).not.toContain(RASTER_QUESTION);
      expect(answerPrompt).toContain('<question>\nand for DEM? step5\n</question>');
      expect(rewritePrompt?.match(/^- /gm)).toHaveLength(3);
    });

    it('should not rewrite the first English message, and search it as it is', async function () {
      const retrieve = vi.spyOn(HybridRetriever.prototype, 'retrieve');
      const requestsBefore = llmRequests().length;

      const chat = await postChat(app, { message: RASTER_QUESTION });

      expect(chat.events.at(-1)?.data).toMatchObject({ outcome: 'answered' });
      expect(
        llmRequests()
          .slice(requestsBefore)
          .map((entry) => entry.kind)
      ).toEqual(['answer']);
      expect(retrieve.mock.calls.map(([, query]) => query)).toEqual([RASTER_QUESTION]);
    });
  });

  describe('a Hebrew question', function () {
    it('should be rewritten to English and retrieve the same pages as its English equivalent', async function () {
      const retrieve = vi.spyOn(HybridRetriever.prototype, 'retrieve');
      const requestsBefore = llmRequests().length;

      const hebrew = await postChat(app, { message: HEBREW_DEM_QUESTION });
      const english = await postChat(app, { message: ENGLISH_DEM_QUESTION });

      expect(hebrew.status).toBe(httpStatusCodes.OK);
      expect(retrieve.mock.calls.map(([, query]) => query)).toEqual([ENGLISH_DEM_QUESTION, ENGLISH_DEM_QUESTION]);
      expect(sourcesOf(hebrew).map((source) => source.url)).toEqual(sourcesOf(english).map((source) => source.url));
      expect(sourcesOf(hebrew)[0]?.title).toBe('Elevation');
      expect(sourcesOf(hebrew).length).toBeGreaterThan(0);
      // one rewrite for the Hebrew one, none for the English one
      expect(
        llmRequests()
          .slice(requestsBefore)
          .map((entry) => entry.kind)
      ).toEqual(['rewrite', 'answer', 'answer']);
    });

    it('should be answered with the Hebrew question itself in the prompt, and a Hebrew answer that keeps the English text of the docs', async function () {
      const requestsBefore = llmRequests().length;

      const chat = await postChat(app, { message: HEBREW_RASTER_QUESTION });

      expect(sourcesOf(chat)[0]?.title).toBe('Catalog');
      expect(textOf(chat)).toMatch(/^לפי התיעוד: .*CSW GetRecords request.*\[1\]$/);
      expect(chat.events.at(-1)?.data).toMatchObject({ outcome: 'answered', citations: [expect.objectContaining({ id: 1 })] });

      const answerPrompt = llmRequests()
        .slice(requestsBefore)
        .find((entry) => entry.kind === 'answer')?.messages[1]?.content;

      expect(answerPrompt).toContain(`<question>\n${HEBREW_RASTER_QUESTION}\n</question>`);
      expect(answerPrompt).not.toContain('How do I find the bounding box');
    });
  });
});
