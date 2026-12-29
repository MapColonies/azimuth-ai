import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildSheetRows, formatSummary, readAnswers, runAnswerEval, type AnswerOne, type AnswerRecord } from '@src/eval/answerEval';
import { createLlmJudge, parseJudgeReply } from '@src/eval/judge';
import { parseSeedSet, type SeedItem } from '@src/eval/seedSet';
import { redactCredentials } from '@src/redaction';
import { CountingChatModel, DailyCapReachedError, UsageLedger } from '@src/eval/usageLedger';
import type { ChatModel, ChatModelEvent } from '@src/llm/chatModel';

const seed = parseSeedSet(
  [
    ...['a', 'b', 'c', 'd'].map((id) => ({
      id,
      question: `SYNTHETIC ${id}`,
      language: 'en',
      kind: 'how_to',
      expectedPages: ['/docs/x'],
      answerPoints: ['point'],
    })),
    { id: 'he', question: 'SYNTHETIC he', language: 'he', kind: 'how_to', expectedPages: ['/docs/x'], answerPoints: [] },
  ]
    .map((item) => JSON.stringify(item))
    .join('\n')
);

function modelOf(text: string, calls: { count: number }): ChatModel {
  return {
    async *stream(): AsyncGenerator<ChatModelEvent> {
      calls.count++;
      await Promise.resolve();
      yield { type: 'start', model: 'm' };
      yield { type: 'delta', text };
    },
  };
}

describe('answer eval', () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'azimuth-answer-test-'));
  let day = '2026-03-01';
  let counter = 0;
  let answersFile: string;
  let ledgerFile: string;

  beforeEach(() => {
    counter++;
    answersFile = path.join(scratch, `run${counter}`, 'answers.jsonl');
    ledgerFile = path.join(scratch, `usage${counter}.json`);
    day = '2026-03-01';
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function ledger(dailyCap: number): UsageLedger {
    return new UsageLedger(ledgerFile, { dailyCap, now: () => new Date(`${day}T12:00:00Z`) });
  }

  /** An answerer that costs the given number of LLM requests per item through the counting model. */
  function answerer(counting: CountingChatModel, callsPerItem: (id: string) => number, outcome: AnswerRecord['outcome'] = 'answered'): AnswerOne {
    return async (item) => {
      let answer = '';
      try {
        for (let call = 0; call < callsPerItem(item.id); call++) {
          for await (const event of counting.stream([])) {
            answer += event.type === 'delta' ? event.text : '';
          }
        }
      } catch {
        // the cap: the runner notices through the ledger
      }
      return {
        id: item.id,
        kind: item.kind,
        language: item.language,
        question: item.question,
        answer,
        outcome,
        citations: [],
        retrievedPages: [],
        expectedPages: item.expectedPages,
        answerPoints: item.answerPoints,
        expectedPageRetrieved: false,
        promptVersion: 'v',
        mode: 'scored',
        answeredAt: 'now',
      };
    };
  }

  it('should stop at the daily cap, counting the extra request of a non-English item, and continue the next day with --resume', async () => {
    const calls = { count: 0 };
    const usage = ledger(4);
    const counting = new CountingChatModel(modelOf('x', calls), usage);
    const deps = { items: seed, ledger: usage, answersFile, answerOne: answerer(counting, (id) => (id === 'he' ? 2 : 1)) };

    // a, b, c, d use 4 requests; the Hebrew item needs 2 more
    const first = await runAnswerEval(deps, { resume: false });

    expect(first).toMatchObject({ completed: 4, pending: 1, stoppedBy: 'daily_cap', usedToday: 4, remainingToday: 0 });
    expect(calls.count).toBe(4);
    expect(formatSummary(first, 4)).toContain('continue tomorrow');

    day = '2026-03-02';
    const tomorrow = ledger(4);
    const second = await runAnswerEval(
      { ...deps, ledger: tomorrow, answerOne: answerer(new CountingChatModel(modelOf('x', calls), tomorrow), (id) => (id === 'he' ? 2 : 1)) },
      { resume: true }
    );

    expect(second).toMatchObject({ completed: 1, alreadyDone: 4, pending: 0, stoppedBy: 'finished', usedToday: 2 });
    expect(JSON.parse(readFileSync(ledgerFile, 'utf-8'))).toEqual({ days: { '2026-03-01': 4, '2026-03-02': 2 } });
  });

  it('should refuse to overwrite an earlier run without --resume', async () => {
    const usage = ledger(50);
    const deps = {
      items: seed.slice(0, 1),
      ledger: usage,
      answersFile,
      answerOne: answerer(new CountingChatModel(modelOf('x', { count: 0 }), usage), () => 1),
    };
    await runAnswerEval(deps, { resume: false });

    await expect(runAnswerEval(deps, { resume: false })).rejects.toThrow('--resume');
  });

  it('should honour --offset and --limit', async () => {
    const usage = ledger(50);
    const deps = { items: seed, ledger: usage, answersFile, answerOne: answerer(new CountingChatModel(modelOf('x', { count: 0 }), usage), () => 1) };

    const summary = await runAnswerEval(deps, { resume: false, offset: 1, limit: 2 });

    expect(summary).toMatchObject({ window: 2, completed: 2 });
    expect((await readAnswers(answersFile)).map((record) => record.id)).toEqual(['b', 'c']);
  });

  it('should not record an item the cap cut off, so resume answers it again', async () => {
    const usage = ledger(1);
    const counting = new CountingChatModel(modelOf('x', { count: 0 }), usage);
    // the item thinks it needs one request but makes two: the second hits the hard cap
    const summary = await runAnswerEval(
      { items: seed.slice(0, 2), ledger: usage, answersFile, answerOne: answerer(counting, () => 2) },
      { resume: false }
    );

    expect(summary).toMatchObject({ completed: 0, pending: 2, stoppedBy: 'daily_cap' });
    await expect(readAnswers(answersFile)).resolves.toEqual([]);
  });

  it("should stop, recording nothing, once the engine's daily token budget refuses an item, and answer it on resume", async () => {
    const usage = ledger(50);
    const counting = new CountingChatModel(modelOf('x', { count: 0 }), usage);
    const answered = answerer(counting, () => 1);
    let budgetLeft = 1;
    const answerOne: AnswerOne = async (item) => {
      if (budgetLeft-- > 0) {
        return answered(item);
      }
      return { ...(await answerer(counting, () => 0, 'error')(item)), errorCode: 'budget_exhausted' };
    };

    const summary = await runAnswerEval({ items: seed.slice(0, 3), ledger: usage, answersFile, answerOne }, { resume: false });

    expect(summary).toMatchObject({ completed: 1, pending: 2, stoppedBy: 'daily_budget' });
    expect((await readAnswers(answersFile)).map((record) => record.id)).toEqual([seed[0]?.id]);
    expect(formatSummary(summary, 50)).toContain('daily token budget');

    const resumed = await runAnswerEval({ items: seed.slice(0, 3), ledger: usage, answersFile, answerOne: answered }, { resume: true });

    expect(resumed).toMatchObject({ completed: 2, alreadyDone: 1, stoppedBy: 'finished' });
  });

  it('should retry errored items on resume and stop after repeated errors', async () => {
    const usage = ledger(50);
    const counting = new CountingChatModel(modelOf('x', { count: 0 }), usage);

    const failing = await runAnswerEval(
      { items: seed, ledger: usage, answersFile, answerOne: answerer(counting, () => 1, 'error') },
      { resume: false }
    );

    expect(failing).toMatchObject({ completed: 3, pending: 2, stoppedBy: 'errors' });

    const retried = await runAnswerEval({ items: seed, ledger: usage, answersFile, answerOne: answerer(counting, () => 1) }, { resume: true });

    expect(retried).toMatchObject({ completed: 5, alreadyDone: 0, stoppedBy: 'finished' });
    expect((await readAnswers(answersFile)).every((record) => record.outcome === 'answered')).toBe(true);
  });

  it('should reserve one more request per item for the judge and record its verdict', async () => {
    const usage = ledger(3);
    const calls = { count: 0 };
    const counting = new CountingChatModel(modelOf('{"verdict":"Correct","reason":"all points"}', calls), usage);
    const judge = createLlmJudge(counting, (text) => text);

    const summary = await runAnswerEval(
      { items: seed.slice(0, 3), ledger: usage, answersFile, answerOne: answerer(counting, () => 1), judge },
      { resume: false }
    );

    // each item costs 2 requests (answer + judge): one item fits in 3, the second needs 2 but only 1 is left
    expect(summary).toMatchObject({ completed: 1, pending: 2, stoppedBy: 'daily_cap' });

    const [record] = await readAnswers(answersFile);

    expect(record).toMatchObject({ llmCalls: 2, judge: { verdict: 'correct', reason: 'all points' } });
  });

  it('should not spend a judge request on a not_covered item, nor reserve one, and mark it in the sheet', async () => {
    const [notCovered] = parseSeedSet(
      JSON.stringify({ id: 'nc', question: 'SYNTHETIC nc', language: 'en', kind: 'how_to', expected: 'not_covered', answerPoints: [] })
    );
    const usage = ledger(1);
    const calls = { count: 0 };
    const counting = new CountingChatModel(modelOf('{"verdict":"correct","reason":"r"}', calls), usage);

    const summary = await runAnswerEval(
      { items: [notCovered!], ledger: usage, answersFile, answerOne: answerer(counting, () => 1), judge: createLlmJudge(counting, (text) => text) },
      { resume: false }
    );

    expect(summary).toMatchObject({ completed: 1, pending: 0 });
    expect(calls.count).toBe(1);
    expect((await readAnswers(answersFile))[0]?.judge).toBeUndefined();
    expect(buildSheetRows(await readAnswers(answersFile), [notCovered!])[0]).toMatchObject({ expected: 'not_covered' });
  });

  it('should leave the item to the human when the judge reply is unusable', async () => {
    const usage = ledger(50);
    const counting = new CountingChatModel(modelOf('not json', { count: 0 }), usage);
    // the judge sends its request through the counting model, then cannot parse the reply
    const judge = createLlmJudge(counting, (text) => text);

    await runAnswerEval({ items: seed.slice(0, 1), ledger: usage, answersFile, answerOne: answerer(counting, () => 1), judge }, { resume: false });

    const [record] = await readAnswers(answersFile);

    expect(record?.judge).toBeUndefined();
    // the failed judge request was sent, so it is counted and the failure leaves a trace
    expect(record).toMatchObject({ llmCalls: 2, judgeError: true });
    expect(usage.usedToday()).toBe(2);
    expect(buildSheetRows(await readAnswers(answersFile), seed)[0]).toMatchObject({ judgeVerdict: '', judgeReason: '(the judge failed)' });
  });

  it('should judge an answer again on --resume when its judge had failed', async () => {
    const usage = ledger(50);
    const failing = new CountingChatModel(modelOf('not json', { count: 0 }), usage);
    await runAnswerEval(
      { items: seed.slice(0, 2), ledger: usage, answersFile, answerOne: answerer(failing, () => 1), judge: createLlmJudge(failing, (text) => text) },
      { resume: false }
    );

    expect((await readAnswers(answersFile)).every((record) => record.judgeError === true)).toBe(true);

    const working = new CountingChatModel(modelOf('{"verdict":"Correct","reason":"ok"}', { count: 0 }), usage);
    const summary = await runAnswerEval(
      { items: seed.slice(0, 2), ledger: usage, answersFile, answerOne: answerer(working, () => 1), judge: createLlmJudge(working, (text) => text) },
      { resume: true }
    );

    expect(summary).toMatchObject({ completed: 0, alreadyDone: 2, rejudged: 2 });

    const records = await readAnswers(answersFile);

    expect(records).toHaveLength(2);
    expect(records.every((record) => record.judge?.verdict === 'correct' && record.judgeError === undefined)).toBe(true);
    // 2 answers + 2 failed judges + 2 new judges
    expect(usage.usedToday()).toBe(6);
  });

  it('should stop at the cap when a judge request is refused, and judge that item on the next day', async () => {
    const usage = ledger(2);
    const counting = new CountingChatModel(modelOf('{"verdict":"Correct","reason":"ok"}', { count: 0 }), usage);
    const judge = createLlmJudge(counting, (text) => text);
    // the answerer costs 2 requests, so the judge request finds the cap used up
    const summary = await runAnswerEval(
      { items: seed.slice(0, 1), ledger: usage, answersFile, answerOne: answerer(counting, () => 2), judge },
      { resume: false, callsPerItem: 1 }
    );

    expect(summary.stoppedBy).toBe('daily_cap');
    expect((await readAnswers(answersFile))[0]).toMatchObject({ judgeError: true });

    day = '2026-03-02';
    const next = ledger(2);
    const again = new CountingChatModel(modelOf('{"verdict":"Correct","reason":"ok"}', { count: 0 }), next);
    const resumed = await runAnswerEval(
      { items: seed.slice(0, 1), ledger: next, answersFile, answerOne: answerer(again, () => 1), judge: createLlmJudge(again, (text) => text) },
      { resume: true }
    );

    expect(resumed.rejudged).toBe(1);
    expect((await readAnswers(answersFile))[0]?.judge?.verdict).toBe('correct');
  });

  it('should refuse a corrupt usage ledger instead of starting from zero', () => {
    writeFileSync(ledgerFile, '{ not json');

    expect(() => ledger(50)).toThrow(/corrupt/);
    expect(() => new UsageLedger(path.join(scratch, 'missing', 'usage.json'), { dailyCap: 50 })).not.toThrow();
  });

  it('should remove credentials from everything the judge sends to the model', async () => {
    const sent: string[] = [];
    const capturing: ChatModel = {
      async *stream(messages): AsyncGenerator<ChatModelEvent> {
        sent.push(...messages.map((message) => message.content));
        await Promise.resolve();
        yield { type: 'delta', text: '{"verdict":"correct","reason":"ok"}' };
      },
    };
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJyZXZpZXdlciJ9.SECRETSIGNATUREREVIEW';
    const item = { ...(seed[0] as SeedItem), answerPoints: [`send x-api-key: SECRETKEY123 with the request`] };
    const record = {
      ...(await answerer(new CountingChatModel(modelOf('x', { count: 0 }), ledger(50)), () => 0)(item)),
      question: `Why 401? Authorization: Bearer ${jwt}`,
      answer: `Your token=SECRETTOKEN456 is expired`,
      llmCalls: 0,
    };

    await createLlmJudge(capturing, (text) => redactCredentials(text).text)(record, item);

    const all = sent.join('\n');

    expect(all).toContain('Bearer <REDACTED>');

    for (const secret of ['SECRETSIGNATUREREVIEW', 'SECRETKEY123', 'SECRETTOKEN456']) {
      expect(all).not.toContain(secret);
    }
  });

  it('should build the sheet in Seed set order with empty verdicts', async () => {
    const usage = ledger(50);
    await runAnswerEval(
      { items: seed, ledger: usage, answersFile, answerOne: answerer(new CountingChatModel(modelOf('an answer', { count: 0 }), usage), () => 1) },
      { resume: false, limit: 2 }
    );

    const rows = buildSheetRows(await readAnswers(answersFile), seed);

    expect(rows.map((entry) => [entry.id, entry.answer, entry.verdict, entry.answerPoints])).toEqual([
      ['a', 'an answer', '', 'point'],
      ['b', 'an answer', '', 'point'],
    ]);
  });

  describe('with a provider that is rate limited', () => {
    const noWait = (waits: number[]) => async (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    };
    /** Like `answerer`, but the attempts `unavailable` picks fail as the engine reports a provider that gave no answer. */
    function flaky(counting: CountingChatModel, unavailable: (id: string, attempt: number) => boolean, asked: string[] = []): AnswerOne {
      const answered = answerer(counting, () => 1);
      return async (item) => {
        asked.push(item.id);
        const record = await answered(item);
        return unavailable(item.id, asked.filter((id) => id === item.id).length)
          ? { ...record, answer: '', outcome: 'error', errorCode: 'llm_unavailable' }
          : record;
      };
    }

    it('should wait and retry an item the LLM could not answer, and record it when it answers, counting every attempt', async () => {
      const usage = ledger(50);
      const waits: number[] = [];
      const counting = new CountingChatModel(modelOf('x', { count: 0 }), usage);

      const summary = await runAnswerEval(
        { items: seed.slice(0, 2), ledger: usage, answersFile, answerOne: flaky(counting, (id, attempt) => id === 'a' && attempt === 1) },
        { resume: false, pacing: { retryWaitMs: 60_000, sleep: noWait(waits) } }
      );

      expect(summary).toMatchObject({ completed: 2, pending: 0, unavailable: 0, stoppedBy: 'finished', usedToday: 3 });
      expect(waits).toEqual([60_000]);
      expect((await readAnswers(answersFile)).map(({ id, outcome, llmCalls }) => ({ id, outcome, llmCalls }))).toEqual([
        { id: 'a', outcome: 'answered', llmCalls: 2 },
        { id: 'b', outcome: 'answered', llmCalls: 1 },
      ]);
    });

    it('should leave an item that stays unavailable pending, not recorded, and answer only the pending ones on --resume', async () => {
      const usage = ledger(50);
      const waits: number[] = [];
      const counting = new CountingChatModel(modelOf('x', { count: 0 }), usage);
      const items = seed.slice(0, 3);

      const first = await runAnswerEval(
        { items, ledger: usage, answersFile, answerOne: flaky(counting, (id) => id === 'b') },
        { resume: false, pacing: { retries: 2, retryWaitMs: 5, sleep: noWait(waits) } }
      );

      expect(first).toMatchObject({ completed: 2, pending: 1, unavailable: 1, stoppedBy: 'finished', usedToday: 5 });
      expect(waits).toEqual([5, 5]);
      expect((await readAnswers(answersFile)).map((record) => record.id)).toEqual(['a', 'c']);
      expect(formatSummary(first, 50)).toContain('1 pending item(s) got no answer');

      const asked: string[] = [];
      const resumed = await runAnswerEval(
        { items, ledger: usage, answersFile, answerOne: flaky(counting, () => false, asked) },
        { resume: true, pacing: { sleep: noWait([]) } }
      );

      expect(asked).toEqual(['b']);
      expect(resumed).toMatchObject({ completed: 1, alreadyDone: 2, pending: 0 });
    });

    it('should stop after three items in a row stayed unavailable', async () => {
      const usage = ledger(50);
      const asked: string[] = [];

      const summary = await runAnswerEval(
        { items: seed, ledger: usage, answersFile, answerOne: flaky(new CountingChatModel(modelOf('x', { count: 0 }), usage), () => true, asked) },
        { resume: false, pacing: { retries: 0, sleep: noWait([]) } }
      );

      expect(summary).toMatchObject({ completed: 0, pending: 5, unavailable: 3, stoppedBy: 'errors' });
      expect(asked).toEqual(['a', 'b', 'c']);
    });

    it('should pause between items', async () => {
      const usage = ledger(50);
      const waits: number[] = [];

      await runAnswerEval(
        {
          items: seed.slice(0, 3),
          ledger: usage,
          answersFile,
          answerOne: answerer(new CountingChatModel(modelOf('x', { count: 0 }), usage), () => 1),
        },
        { resume: false, pacing: { pauseMs: 30_000, sleep: noWait(waits) } }
      );

      expect(waits).toEqual([30_000, 30_000]);
    });

    it('should leave out of the sheet an answer an older run recorded as llm_unavailable', async () => {
      const usage = ledger(50);
      await runAnswerEval(
        {
          items: seed.slice(0, 1),
          ledger: usage,
          answersFile,
          answerOne: answerer(new CountingChatModel(modelOf('x', { count: 0 }), usage), () => 1),
        },
        { resume: false }
      );
      const [answered] = await readAnswers(answersFile);
      writeFileSync(answersFile, `${JSON.stringify({ ...answered, id: 'b', outcome: 'error', errorCode: 'llm_unavailable', answer: '' })}\n`, {
        flag: 'a',
      });

      expect(buildSheetRows(await readAnswers(answersFile), seed).map((row) => row.id)).toEqual(['a']);
    });
  });
});

describe('counting model', () => {
  it('should refuse over the cap without sending a request', async () => {
    const calls = { count: 0 };
    const usage = new UsageLedger(path.join(os.tmpdir(), `azimuth-ledger-${process.pid}.json`), {
      dailyCap: 0,
      now: () => new Date('2026-03-01T00:00:00Z'),
    });
    const counting = new CountingChatModel(modelOf('x', calls), usage);

    await expect(counting.stream([]).next()).rejects.toThrow(DailyCapReachedError);
    expect(calls.count).toBe(0);
    expect(usage.capReached).toBe(true);
  });
});

describe('judge reply', () => {
  it('should parse a JSON verdict wrapped in a fence or text', () => {
    expect(parseJudgeReply('```json\n{"verdict":"Partial","reason":" missed one "}\n```')).toEqual({ verdict: 'partial', reason: 'missed one' });
    expect(() => parseJudgeReply('no json here')).toThrow();
    expect(() => parseJudgeReply('{"verdict":"great"}')).toThrow('valid verdict');
  });
});
