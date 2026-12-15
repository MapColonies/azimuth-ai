import { describe, expect, it } from 'vitest';
import {
  compareRuns,
  createRecord,
  formatHistory,
  formatTeamSummary,
  groupTrends,
  questionSetName,
  resumeProblems,
  versionChanges,
  withAnswers,
  withCorrectness,
  type BenchmarkRecord,
  type EngineVersions,
  type QuestionSetIdentity,
} from '@src/eval/benchmark';
import type { SheetRow } from '@src/eval/gradingSheet';
import type { ItemRetrieval, VariantReport } from '@src/eval/retrievalEval';
import { scoreSheet } from '@src/eval/scoring';
import { KINDS } from '@src/eval/seedSet';

const SET: QuestionSetIdentity = { name: 'interim-v1', hash: 'a'.repeat(64), items: 4 };

const VERSIONS: EngineVersions = {
  engine: '0.1.0',
  commit: '1234567890ab',
  corpus: 'c'.repeat(64),
  answerPrompt: 'answer-v6',
  rewritePrompt: 'rewrite-v1',
  models: ['primary', 'fallback'],
  embeddingModel: 'Xenova/bge-small-en-v1.5',
  chunker: 1,
  workedExamples: 'e'.repeat(64),
  settings: { 'retrieval.topK': 8, 'retrieval.relevanceFloor': 0.65, 'corpus.chunkMaxTokens': 480 },
};

function item(id: string, hit: boolean, kind = 'how_to'): ItemRetrieval {
  return {
    id,
    kind,
    language: 'en',
    via: 'question',
    hit,
    ...(hit ? { rank: 1 } : {}),
    servedHit: hit,
    topPages: ['/docs/secret-path'],
    belowFloor: false,
  };
}

function variant(results: ItemRetrieval[], notCovered: { id: string; belowFloor: boolean }[] = []): VariantReport {
  const stats = (list: ItemRetrieval[]): { items: number; hits: number; rate?: number } => ({
    items: list.length,
    hits: list.filter((entry) => entry.hit).length,
    rate: list.length === 0 ? undefined : list.filter((entry) => entry.hit).length / list.length,
  });
  const below = notCovered.filter((entry) => entry.belowFloor).length;
  return {
    name: 'baseline',
    workedExamples: true,
    k: 5,
    overall: stats(results),
    servedHitRate: 0.5,
    byQuery: { question: stats(results), searchQueryEn: stats([]) },
    byKind: Object.fromEntries(KINDS.map((kind) => [kind, stats(results.filter((entry) => entry.kind === kind))])),
    verdict: 'FAIL',
    belowFloor: { items: [], hits: 0 },
    notCovered: {
      items: notCovered.length,
      belowFloor: below,
      rate: notCovered.length === 0 ? undefined : below / notCovered.length,
      results: notCovered,
    },
    skipped: [{ id: 'he-no-form', reason: 'not English and no searchQueryEn' }],
    results,
  };
}

function row(id: string, verdict: string, extra: Partial<SheetRow> = {}): SheetRow {
  return {
    id,
    kind: 'how_to',
    expected: 'answer',
    language: 'en',
    question: `SECRET QUESTION ${id}`,
    answer: 'SECRET ANSWER',
    citations: '',
    outcome: 'answered',
    answerPoints: '',
    verdict,
    notes: '',
    judgeVerdict: '',
    judgeReason: '',
    ...extra,
  };
}

function record(
  run: string,
  day: string,
  results: ItemRetrieval[],
  options: { versions?: Partial<EngineVersions>; set?: QuestionSetIdentity } = {}
): BenchmarkRecord {
  return createRecord({
    run,
    questionSet: options.set ?? SET,
    versions: { ...VERSIONS, ...options.versions },
    retrieval: variant(results, [
      { id: 'nc1', belowFloor: true },
      { id: 'nc2', belowFloor: false },
    ]),
    now: new Date(`${day}T10:00:00Z`),
  });
}

describe('benchmark history', () => {
  it('should name a question set after its file', () => {
    expect(questionSetName('/home/u/private/azimuth-ai/interim-v1.jsonl')).toBe('interim-v1');
  });

  it('should record the versions, the set and per-item hits, without page paths or question text', () => {
    const created = record('base', '2026-12-15', [item('q1', true), item('q2', false, 'failing_request')]);

    expect(created).toMatchObject({
      run: 'base',
      startedAt: '2026-12-15T10:00:00.000Z',
      updatedAt: '2026-12-15T10:00:00.000Z',
      questionSet: SET,
      versions: VERSIONS,
      retrieval: {
        k: 5,
        overall: { items: 2, hits: 1, rate: 0.5 },
        notCovered: { items: 2, belowFloor: 1, rate: 0.5 },
        notMeasurable: ['he-no-form'],
        items: [
          { id: 'q1', hit: true, rank: 1 },
          { id: 'q2', hit: false },
        ],
        notCoveredItems: [
          { id: 'nc1', belowFloor: true },
          { id: 'nc2', belowFloor: false },
        ],
      },
    });
    expect(created.correctness).toBeUndefined();
    expect(JSON.stringify(created)).not.toContain('/docs/secret-path');
  });

  it('should add the answer progress, then the correctness of the graded sheet, to the same record', () => {
    const base = record('base', '2026-12-15', [item('q1', true)]);
    const answered = withAnswers(base, { answered: 3, pending: 1 }, new Date('2026-12-16T00:00:00Z'));
    const rows = [
      row('q1', 'correct'),
      row('q2', 'p'),
      row('q3', ''),
      row('nc1', '', { expected: 'not_covered', outcome: 'not_covered' }),
      row('nc2', '', { expected: 'not_covered', outcome: 'answered' }),
    ];
    const scored = withCorrectness(answered, scoreSheet(rows), rows, new Date('2026-12-17T00:00:00Z'));

    expect(scored.answers).toEqual({ answered: 3, pending: 1 });
    expect(scored.startedAt).toBe(base.startedAt);
    expect(scored.updatedAt).toBe('2026-12-17T00:00:00.000Z');
    expect(scored.correctness).toMatchObject({
      complete: false,
      graded: 2,
      correct: 1,
      correctRate: 0.5,
      notCovered: { items: 2, refused: 1, rate: 0.5 },
      items: [
        { id: 'q1', verdict: 'correct' },
        { id: 'q2', verdict: 'partial' },
        { id: 'q3', verdict: 'ungraded' },
      ],
      notCoveredItems: [
        { id: 'nc1', refused: true },
        { id: 'nc2', refused: false },
      ],
    });
    expect(JSON.stringify(scored)).not.toMatch(/SECRET/);
  });

  it('should name every version and setting that changed', () => {
    const next: EngineVersions = {
      ...VERSIONS,
      answerPrompt: 'answer-v7',
      models: ['other'],
      commit: undefined,
      settings: { ...VERSIONS.settings, 'retrieval.topK': 10, 'corpus.chunkOverlapTokens': 32 },
    };

    expect(versionChanges(VERSIONS, next)).toEqual([
      'commit 1234567890ab → (none)',
      'answer prompt answer-v6 → answer-v7',
      'models primary > fallback → other',
      'retrieval.topK 8 → 10',
      'corpus.chunkOverlapTokens (none) → 32',
    ]);
    expect(versionChanges(VERSIONS, { ...VERSIONS })).toEqual([]);
  });

  it('should refuse to resume a run when the set or a version changed since it started', () => {
    const started = record('base', '2026-12-15', [item('q1', true)]);

    expect(resumeProblems(started, SET, VERSIONS)).toEqual([]);
    expect(resumeProblems(started, { ...SET, hash: 'b'.repeat(64) }, { ...VERSIONS, corpus: 'd'.repeat(64) })).toEqual([
      'the question set changed (aaaaaaaaaaaa → bbbbbbbbbbbb)',
      `Corpus ${'c'.repeat(12)} → ${'d'.repeat(12)}`,
    ]);
  });

  it('should keep runs over different sets, or over a changed set, in separate trends, ordered by date', () => {
    const trends = groupTrends([
      record('later', '2026-12-20', [item('q1', true)]),
      record('changed', '2026-12-18', [item('q1', true)], { set: { ...SET, hash: 'b'.repeat(64) } }),
      record('first', '2026-12-15', [item('q1', true)]),
      record('seed', '2026-12-16', [item('q1', true)], { set: { name: 'seed', hash: 'f'.repeat(64), items: 40 } }),
    ]);

    expect(trends.map((trend) => [trend.name, trend.hash.slice(0, 1), trend.runs.map((run) => run.run)])).toEqual([
      ['interim-v1', 'a', ['first', 'later']],
      ['interim-v1', 'b', ['changed']],
      ['seed', 'f', ['seed']],
    ]);
  });

  describe('comparison with the previous run', () => {
    const previous = withCorrectness(
      record('base', '2026-12-15', [item('q1', true), item('q2', false), item('q3', true, 'failing_request')]),
      scoreSheet([row('q1', 'correct'), row('q2', 'incorrect'), row('nc1', '', { expected: 'not_covered', outcome: 'not_covered' })]),
      [row('q1', 'correct'), row('q2', 'incorrect'), row('nc1', '', { expected: 'not_covered', outcome: 'not_covered' })],
      new Date('2026-12-16T00:00:00Z')
    );
    const last = withCorrectness(
      createRecord({
        run: 'prompt-v7',
        questionSet: SET,
        versions: { ...VERSIONS, answerPrompt: 'answer-v7' },
        retrieval: variant(
          [item('q1', false), item('q2', true), item('q3', true, 'failing_request')],
          [
            { id: 'nc1', belowFloor: false },
            { id: 'nc2', belowFloor: false },
          ]
        ),
        now: new Date('2026-12-20T10:00:00Z'),
      }),
      scoreSheet([row('q1', 'partial'), row('q2', 'correct'), row('nc1', '', { expected: 'not_covered', outcome: 'answered' })]),
      [row('q1', 'partial'), row('q2', 'correct'), row('nc1', '', { expected: 'not_covered', outcome: 'answered' })],
      new Date('2026-12-21T00:00:00Z')
    );

    it('should report the change of every metric and the items that flipped', () => {
      const comparison = compareRuns(previous, last);

      expect(comparison.versionChanges).toEqual(['answer prompt answer-v6 → answer-v7']);
      expect(comparison.metrics.find((metric) => metric.metric === 'hit@5')).toEqual({ metric: 'hit@5', previous: 2 / 3, last: 2 / 3, delta: 0 });
      expect(comparison.metrics.find((metric) => metric.metric === 'hit@5 how_to')).toMatchObject({ previous: 0.5, last: 0.5 });
      expect(comparison.metrics.find((metric) => metric.metric === 'not_covered under the floor')).toMatchObject({ previous: 0.5, last: 0 });
      expect(comparison.metrics.find((metric) => metric.metric === 'correct')).toMatchObject({ previous: 0.5, last: 0.5 });
      expect(comparison.retrieval).toEqual({ toMiss: ['q1'], toHit: ['q2'] });
      expect(comparison.floor).toEqual({ nowAbove: ['nc1'], nowBelow: [] });
      expect(comparison.verdicts).toEqual([
        { id: 'q1', from: 'correct', to: 'partial' },
        { id: 'q2', from: 'incorrect', to: 'correct' },
      ]);
      expect(comparison.refusals).toEqual({ nowAnswered: ['nc1'], nowRefused: [] });
    });

    it('should print the history per set with the comparison and the versions', () => {
      const text = formatHistory(groupTrends([previous, last]));

      expect(text).toContain('Question set interim-v1 (hash aaaaaaaaaaaa, 4 items), 2 runs');
      expect(text).toMatch(/2026-12-15 +base +66\.7% +50\.0% +100\.0% +50\.0% +1\/1 /);
      expect(text).toContain('answer prompt answer-v6 → answer-v7');
      expect(text).toContain('"prompt-v7" vs "base"');
      expect(text).toContain('hit → miss: q1');
      expect(text).toContain('miss → hit: q2');
      expect(text).toContain('q1 correct → partial');
      expect(text).toContain('not_covered now answered: nc1');
      expect(text).not.toContain('provisional');
      expect(text).toContain(`base: engine 0.1.0 (1234567890ab), Corpus ${'c'.repeat(12)}`);
    });

    it('should show a run without a scored sheet as pending and a single run without a comparison', () => {
      const text = formatHistory(groupTrends([record('only', '2026-12-15', [item('q1', true)])]));

      expect(text).toMatch(/only +100\.0% .*pending/);
      expect(text).toContain('first run of this set');
      expect(text).not.toContain(' vs ');
    });

    it('should show a scored sheet that holds no answers yet as pending, not as provisional', () => {
      const text = formatHistory(groupTrends([withCorrectness(record('empty', '2026-12-15', [item('q1', true)]), scoreSheet([]), [], new Date())]));

      expect(text).toMatch(/empty +100\.0% .*pending +pending/);
      expect(text).not.toContain('provisional');
    });

    it('should mark a correctness with ungraded answers as provisional', () => {
      const rows = [row('q1', 'correct'), row('q2', '')];
      const text = formatHistory(
        groupTrends([withCorrectness(record('half', '2026-12-15', [item('q1', true)]), scoreSheet(rows), rows, new Date())])
      );

      expect(text).toMatch(/half .* 100\.0%\*/);
      expect(text).toContain('* provisional: 1 of 2 answers not graded yet');
    });

    it('should write a team summary with scores and versions only: no item ids, questions or answers', () => {
      const text = formatTeamSummary(groupTrends([previous, last])[0]!);

      expect(text).toContain('| 2026-12-20 | prompt-v7 |');
      expect(text).toContain('answer-v7');
      expect(text).toContain('interim-v1 (aaaaaaaaaaaa, 4 items)');
      expect(text).toContain('hit@5 66.7% (+0.0 pp): 1 item hit → miss, 1 miss → hit; correct 50.0% (+0.0 pp): 2 verdicts changed');
      expect(text).not.toMatch(/\bq[123]\b|nc1|SECRET/);
    });
  });
});
