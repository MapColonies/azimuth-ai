import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mergeHumanColumns, normalizeVerdict, parseCsv, parseSheet, readSheet, serialize, writeSheet, type SheetRow } from '@src/eval/gradingSheet';
import { formatMilestoneReport, scoreSheet } from '@src/eval/scoring';
import type { RetrievalReport } from '@src/eval/retrievalEval';

function row(id: string, verdict: string, extra: Partial<SheetRow> = {}): SheetRow {
  return {
    id,
    kind: 'how_to',
    expected: 'answer',
    language: 'en',
    question: `SYNTHETIC question ${id}`,
    answer: 'an answer, with "quotes"\nand a second line',
    citations: '[1] Page (https://portal.test/docs/a)',
    outcome: 'answered',
    answerPoints: 'point one\npoint two',
    verdict,
    notes: '',
    judgeVerdict: '',
    judgeReason: '',
    ...extra,
  };
}

describe('grading sheet', () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'azimuth-sheet-test-'));

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('should round trip rows with commas, quotes and line breaks through CSV and JSONL files', async () => {
    const rows = [row('a', ''), row('b', 'correct', { notes: 'fine, really' })];

    for (const name of ['sheet.csv', 'sheet.jsonl']) {
      const file = path.join(scratch, name);
      await writeSheet(file, rows);

      await expect(readSheet(file)).resolves.toEqual(rows);
    }
  });

  it('should neutralize spreadsheet formulas in CSV cells and restore them on reading', async () => {
    const risky = ['=HYPERLINK("http://x","y")', '- first step', '+1', '@SUM(A1)', "'=already quoted", "'plain"];
    const rows = risky.map((text, index) => row(`r${index}`, '', { question: text, answer: text }));
    const file = path.join(scratch, 'formulas.csv');
    await writeSheet(file, rows);

    const raw = readFileSync(file, 'utf-8');

    expect(raw).toContain(`'=HYPERLINK`);
    expect(raw).toContain(`,'- first step,`);
    expect(raw).not.toMatch(/(^|,)[=+@-]/m);
    await expect(readSheet(file)).resolves.toEqual(rows);
  });

  it('should parse CSV with CRLF line endings, a BOM and a missing final newline', () => {
    expect(parseCsv('﻿a,b\r\n"x,1",y')).toEqual([
      ['a', 'b'],
      ['x,1', 'y'],
    ]);
    expect(parseSheet(serialize([row('a', 'p')], 'csv').replace(/\n/g, '\r\n'), 'csv')[0]?.verdict).toBe('p');
  });

  it('should keep the human verdicts and notes when the sheet is regenerated', () => {
    const merged = mergeHumanColumns([row('a', ''), row('b', ''), row('c', '')], [row('a', 'correct', { notes: 'ok' }), row('z', 'incorrect')]);

    expect(merged.map((entry) => [entry.id, entry.verdict, entry.notes])).toEqual([
      ['a', 'correct', 'ok'],
      ['b', '', ''],
      ['c', '', ''],
    ]);
  });

  it('should not give a verdict to a different answer: error, graded, retried, answered', () => {
    const errored = row('a', '', { outcome: 'error', answer: '(no answer: llm_unavailable)' });
    const graded = mergeHumanColumns([errored], []).map((entry) => ({ ...entry, verdict: 'incorrect', notes: 'no answer at all' }));
    const retried = row('a', '', { answer: 'According to the documentation' });

    const [regenerated] = mergeHumanColumns([retried], graded);

    expect(regenerated).toMatchObject({ outcome: 'answered', verdict: '' });
    expect(regenerated?.notes).toContain('grade it again');
    expect(regenerated?.notes).toContain('no answer at all');

    // the next regeneration with the same answer keeps what the human writes now
    const regraded = [{ ...(regenerated as SheetRow), verdict: 'correct' }];

    expect(mergeHumanColumns([retried], regraded)[0]).toMatchObject({ verdict: 'correct' });
  });

  it('should keep a verdict when only line endings of the answer differ (a CSV round trip)', () => {
    const merged = mergeHumanColumns([row('a', '', { answer: 'one\ntwo' })], [row('a', 'partial', { answer: 'one\r\ntwo ' })]);

    expect(merged[0]?.verdict).toBe('partial');
  });

  it('should normalize verdict spellings', () => {
    expect(['Correct', ' y ', 'P', 'wrong', 'No', '', 'maybe'].map(normalizeVerdict)).toEqual([
      'correct',
      'correct',
      'partial',
      'incorrect',
      'incorrect',
      undefined,
      undefined,
    ]);
  });
});

describe('scoring', () => {
  const rows = [
    ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => row(id, 'correct', { judgeVerdict: id === 'a' ? 'incorrect' : 'correct' })),
    row('h', 'partial'),
    row('i', 'incorrect', { kind: 'failing_request' }),
    row('j', 'incorrect', { kind: 'failing_request' }),
  ];

  it('should compute strict correctness over the graded rows and check it against the pass mark', () => {
    const score = scoreSheet(rows);

    expect(score).toMatchObject({
      graded: 10,
      correct: 7,
      partial: 1,
      incorrect: 2,
      correctRate: 0.7,
      lenientRate: 0.8,
      complete: true,
      verdict: 'PASS',
    });
    expect(score.byKind.failing_request).toMatchObject({ graded: 2, correct: 0 });
    expect(score.judgeAgreement).toEqual({ compared: 7, agreed: 6, rate: 6 / 7 });
  });

  it('should fail below the pass mark and flag ungraded and unrecognized rows as provisional', () => {
    const score = scoreSheet([row('a', 'correct'), row('b', 'incorrect'), row('c', ''), row('d', 'maybe')]);

    expect(score).toMatchObject({ graded: 2, ungraded: 1, unrecognized: ['d'], correctRate: 0.5, complete: false, verdict: 'FAIL' });
  });

  it('should score not_covered rows by their outcome, outside the human rate, and name answerable rows refused as not_covered', () => {
    const score = scoreSheet([
      row('a', 'correct'),
      row('b', '', { outcome: 'not_covered' }),
      row('n1', '', { expected: 'not_covered', outcome: 'not_covered' }),
      row('n2', 'correct', { expected: 'not_covered', outcome: 'answered' }),
      row('n3', '', { expected: 'not_covered', outcome: 'error' }),
    ]);

    expect(score).toMatchObject({ total: 2, graded: 1, ungraded: 1, correct: 1, correctRate: 1, complete: false });
    expect(score.notCovered).toEqual({
      items: 2,
      refused: 1,
      rate: 0.5,
      results: [
        { id: 'n1', refused: true },
        { id: 'n2', refused: false },
      ],
    });
    expect(score.wronglyRefused).toEqual(['b']);

    const text = formatMilestoneReport(undefined, score);

    expect(text).toContain('not_covered items refused   1/2 50.0% (scored from the outcome, no human verdict)');
    expect(text).toContain('answerable items refused as not_covered: b');
    expect(formatMilestoneReport(undefined, score, 4)).not.toContain('a subset');
    expect(formatMilestoneReport(undefined, score, 5)).toContain('a subset, 4 of 5');
  });

  it('should read a sheet without the expected column as all answerable', () => {
    const csv = 'id,kind,outcome,verdict\na,how_to,answered,correct\n';

    expect(parseSheet(csv, 'csv')[0]?.expected).toBe('');
    expect(scoreSheet(parseSheet(csv, 'csv'))).toMatchObject({ total: 1, correct: 1, notCovered: { items: 0, refused: 0 } });
  });

  it('should have no verdict without graded rows', () => {
    expect(scoreSheet([row('a', '')])).toMatchObject({ graded: 0, verdict: 'NO_DATA', complete: false });
  });

  it('should report both marks', () => {
    const retrieval = {
      k: 5,
      items: 22,
      variants: [{ name: 'baseline', overall: { items: 20, hits: 18, rate: 0.9 }, skipped: [{ id: 'h1' }, { id: 'h2' }] }],
    } as unknown as RetrievalReport;

    const text = formatMilestoneReport(retrieval, scoreSheet(rows), 40);

    expect(text).toContain('retrieval hit@5      90.0% over 20 items, pass mark 85.0%: PASS');
    expect(text).toContain('answer correctness   70.0% (7 correct, 1 partial, 2 incorrect of 10 graded), pass mark 70.0%: PASS');
    expect(text).toContain('a subset, 10 of 40 Seed set items');
    expect(text).toContain('2 of 22 items are not in this rate');
    expect(formatMilestoneReport(undefined, undefined)).toContain('not measured');
  });

  it('should not compare a hit@10 or a path weights experiment with the milestone mark as if it were the engine as configured', () => {
    const base = { items: 20, variants: [{ name: 'baseline', overall: { items: 20, hits: 20, rate: 1 }, skipped: [] }] };
    const atTen = formatMilestoneReport({ ...base, k: 10 } as unknown as RetrievalReport, undefined);
    const experiment = formatMilestoneReport(
      { ...base, k: 5, variants: [{ ...base.variants[0], pathWeights: [] }] } as unknown as RetrievalReport,
      undefined
    );

    expect(atTen).toContain('not measured: the retrieval report is hit@10');
    expect(atTen).not.toContain('PASS');
    expect(experiment).toContain('replaces the configured path weights');
  });
});
