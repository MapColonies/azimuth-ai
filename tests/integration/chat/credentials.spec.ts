import { randomUUID } from 'node:crypto';
import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import httpStatusCodes from 'http-status-codes';
import request from 'supertest';
import type { Application } from 'express';
import type { DependencyContainer } from 'tsyringe';
import { initConfig } from '@common/config';
import { CorpusIngestionService } from '@src/corpus/corpusIngestionService';
import type { ChatModel } from '@src/llm/chatModel';
import { HashingEmbedder, InMemoryCorpusFetcher, loadFixtureCorpus } from '../../helpers/fakes';
import { captureLogs, type LogCapture } from '../../helpers/captureLogs';
import { parseSse } from '../../helpers/sse';
import { CREDENTIAL_VALUES, POSITIVE_CASES } from '../../unit/redaction/fixtures';
import { createMigratedSchema, type TestSchema } from '../helpers/db';
import { buildEngine, startFakeLlm, type FakeLlm } from '../helpers/engine';

interface QaLogRow {
  conversationId: string;
  messageId: string;
  question: string;
  answer: string;
  outcome: string;
  citations: { id: number; url: string }[];
  corpusVersion: string | null;
  promptVersion: string | null;
  askedAt: Date;
  finishedAt: Date;
}

const REDACTED = '<REDACTED>';
const QUESTION = 'How do I find the bounding box of a raster layer in the catalog?';

/** A phrase that no code, fixture or corpus page contains: if it shows up in a log, question text is being logged. */
function newMarker(): string {
  return `quokka telescope marmalade ${randomUUID()}`;
}

/** One message with every credential form of the fixture, behind the question. */
function messageWith(marker: string): string {
  return [`${marker} ${QUESTION}`, ...POSITIVE_CASES.map((fixture) => fixture.input)].join('\n');
}

/** The text of every message of every request the fake LLM received. */
function sentToLlm(llm: FakeLlm): string {
  return (llm.stats.requestBodies ?? []).join('\n');
}

describe('credentials never stored, sent or logged', function () {
  let schema: TestSchema;
  let llm: FakeLlm;
  let logs: LogCapture;
  let app: Application;
  let container: DependencyContainer;

  async function qaLog(): Promise<QaLogRow[]> {
    const { rows } = await schema.pool
      .query<QaLogRow>(`SELECT conversation_id AS "conversationId", message_id AS "messageId", question, answer, outcome, citations,
            corpus_version AS "corpusVersion", prompt_version AS "promptVersion", asked_at AS "askedAt", finished_at AS "finishedAt"
     FROM qa_log ORDER BY id`);
    return rows;
  }

  async function post(application: Application, body: string): Promise<request.Response> {
    return request(application).post('/v1/chat').set('Content-Type', 'application/json').send(body);
  }

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('credentials_test');
    llm = await startFakeLlm();
    logs = captureLogs();
    ({ app, container } = await buildEngine({
      pool: schema.pool,
      fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
      embedder: new HashingEmbedder(),
      chatModel: llm.chatModel(),
      logger: logs.logger,
      // the message carries every credential form of the fixture, far over the question size limit (MAPCO-12499) of a real widget question
      configOverrides: { 'services.limits.maxQuestionChars': 50_000 },
    }));
    const result = await container.resolve(CorpusIngestionService).ingest();
    if (result.status !== 'ingested') {
      throw new Error(`the fixture corpus was not ingested: ${result.status}`);
    }
  });

  afterAll(async function () {
    await llm.close();
    await schema.drop();
  });

  it('should have every credential value of the fixture in the message it posts', function () {
    const message = messageWith(newMarker());

    expect(CREDENTIAL_VALUES.filter((value) => !message.includes(value))).toEqual([]);
  });

  describe('a message with every credential form', function () {
    const marker = newMarker();
    let response: request.Response;
    let completionsBefore: number;

    beforeAll(async function () {
      completionsBefore = llm.stats.completions;
      response = await post(app, JSON.stringify({ message: messageWith(marker) }));
    });

    it('should be answered, so the whole pipeline ran', function () {
      const events = parseSse(response.text);

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(events.at(-1)).toMatchObject({ event: 'done', data: { outcome: 'answered' } });
      expect(llm.stats.completions).toBe(completionsBefore + 1);
    });

    it('should log neither a credential value nor the question', function () {
      const output = logs.text();

      expect(output).toContain('question handled');
      expect(CREDENTIAL_VALUES.filter((value) => output.includes(value))).toEqual([]);
      expect(output).not.toContain(marker);
      expect(output).not.toContain('quokka');
    });

    it('should log only the kinds and counts of what it removed', function () {
      const handled = logs
        .lines()
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.msg === 'question handled');

      expect(handled).toMatchObject({
        outcome: 'answered',
        redactedCredentials: expect.any(Number) as number,
        redactionKinds: expect.any(Object) as object,
      });
      expect(handled?.redactedCredentials).toBeGreaterThan(POSITIVE_CASES.length - 1);
    });

    it('should send the LLM only redacted text', function () {
      const sent = sentToLlm(llm);

      expect(sent).toContain(marker);
      expect(sent).toContain(REDACTED);
      expect(CREDENTIAL_VALUES.filter((value) => sent.includes(value))).toEqual([]);
    });

    it('should keep the redacted question, the answer and the citations in the grading log', async function () {
      const rows = (await qaLog()).filter((row) => row.question.includes(marker));

      expect(rows).toHaveLength(1);

      const [row] = rows as [QaLogRow];
      const done = parseSse(response.text).at(-1)?.data as { conversationId: string; messageId: string; citations: { id: number; url: string }[] };

      expect(row.question).toContain(REDACTED);
      expect(CREDENTIAL_VALUES.filter((value) => row.question.includes(value) || row.answer.includes(value))).toEqual([]);
      expect(row).toMatchObject({ outcome: 'answered', conversationId: done.conversationId, messageId: done.messageId });

      // the answer as shown: the message quotes a 401 among its credentials, so the request check explains it
      const shown = parseSse(response.text)
        .filter((event) => event.event === 'text')
        .map((event) => (event.data as { delta: string }).delta)
        .join('');

      expect(row.answer).toBe(shown);
      expect(row.answer).not.toBe('');
      expect(row.citations).toEqual(done.citations);
      expect(row.corpusVersion).toBe('fixture-v1');
      expect(row.promptVersion).toEqual(expect.any(String));
      expect(row.finishedAt.getTime()).toBeGreaterThanOrEqual(row.askedAt.getTime());
    });

    it('should not answer the user with a credential either', function () {
      expect(CREDENTIAL_VALUES.filter((value) => response.text.includes(value))).toEqual([]);
    });
  });

  describe('every outcome is logged without the raw text', function () {
    it('should log a question the model found not covered, redacted, with its outcome', async function () {
      const marker = newMarker();

      const response = await post(
        app,
        JSON.stringify({ message: `${marker} raster layer bounding box fake:not-covered ?token=${CREDENTIAL_VALUES[0]}` })
      );

      expect(parseSse(response.text).at(-1)).toMatchObject({ event: 'done', data: { outcome: 'not_covered' } });

      const row = (await qaLog()).find((entry) => entry.question.includes(marker));

      expect(row).toMatchObject({
        outcome: 'not_covered',
        question: `${marker} raster layer bounding box fake:not-covered ?token=${REDACTED}`,
        citations: [],
      });
      expect(logs.text()).not.toContain(marker);
      expect(logs.text()).not.toContain(CREDENTIAL_VALUES[0]);
    });

    it('should log an LLM failure with its outcome and without the question or the error message', async function () {
      const marker = newMarker();
      const quotingModel: ChatModel = {
        // eslint-disable-next-line require-yield -- fails like a provider that quotes the prompt in its error
        stream: async function* (messages): AsyncGenerator<never> {
          await Promise.resolve();
          throw new Error(`provider rejected the prompt: ${JSON.stringify(messages)}`);
        },
      };
      const { app: failingApp } = await buildEngine({
        pool: schema.pool,
        fetcher: new InMemoryCorpusFetcher(loadFixtureCorpus()),
        embedder: new HashingEmbedder(),
        chatModel: quotingModel,
        logger: logs.logger,
      });

      const response = await post(failingApp, JSON.stringify({ message: `${marker} ${QUESTION} ?token=${CREDENTIAL_VALUES[0]}` }));

      expect(parseSse(response.text).at(-1)).toEqual({ event: 'error', data: { code: 'internal', message: 'internal error' } });
      expect(response.text).not.toContain(marker);

      const row = (await qaLog()).find((entry) => entry.question.includes(marker));

      expect(row).toMatchObject({ outcome: 'error', answer: '' });
      expect(logs.text()).toContain('answering failed');
      expect(logs.text()).not.toContain(marker);
      expect(logs.text()).not.toContain(CREDENTIAL_VALUES[0]);
    });
  });

  describe('requests that never reach the answering', function () {
    it('should not echo or log the text of a malformed body', async function () {
      const marker = newMarker();

      const response = await post(app, `{"message": "${marker} ?token=${CREDENTIAL_VALUES[0]}`);

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.body).toEqual({ code: 'invalid_request', message: 'the request body is not valid JSON' });
      expect(response.text).not.toContain(marker);
      expect(logs.text()).not.toContain(marker);
      expect(logs.text()).not.toContain(CREDENTIAL_VALUES[0]);
    });

    it('should not echo or log a body that fails validation', async function () {
      const marker = newMarker();

      const response = await post(app, JSON.stringify({ message: 42, [marker]: CREDENTIAL_VALUES[0] }));

      expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
      expect(response.text).not.toContain(CREDENTIAL_VALUES[0]);
      expect(logs.text()).not.toContain(marker);
      expect(logs.text()).not.toContain(CREDENTIAL_VALUES[0]);
    });

    it('should log neither the query string nor the credential headers of a request', async function () {
      const marker = newMarker();

      await request(app)
        .post(`/v1/chat?access_token=${CREDENTIAL_VALUES[0]}&q=${marker}`)
        .set('Content-Type', 'application/json')
        .set('X-Auth-Token', CREDENTIAL_VALUES[1] as string)
        .set('Authorization', `Bearer ${CREDENTIAL_VALUES[2] as string}`)
        .send(JSON.stringify({ message: 7 }));

      expect(logs.text()).toContain('/v1/chat');
      expect(logs.text()).not.toContain(marker);
      expect(logs.text()).not.toContain(CREDENTIAL_VALUES[0]);
      expect(logs.text()).not.toContain(CREDENTIAL_VALUES[1]);
      expect(logs.text()).not.toContain(CREDENTIAL_VALUES[2]);
    });
  });
});
