import path from 'node:path';
import { normalizeVerdict, type SheetRow, type Verdict } from './gradingSheet';
import { PERCENT, SHORT_VERSION_LENGTH, percent } from './passMarks';
import type { HitStats, VariantReport } from './retrievalEval';
import type { CorrectnessScore } from './scoring';
import { KINDS } from './seedSet';

/** Which question set a run measured. Runs are only compared within one name and hash: a changed set starts a new trend. */
interface QuestionSetIdentity {
  /** The file name without its extension, e.g. `interim-v1`. */
  name: string;
  /** SHA-256 of the file, the same hash the Worked examples guard compares. */
  hash: string;
  items: number;
}

/** Everything a major engine change can touch, so a drop in the history can be traced to the change that caused it. */
interface EngineVersions {
  engine: string;
  /** `git describe --dirty` of the work tree the run was made from; absent outside a git checkout. */
  commit?: string;
  corpus: string;
  answerPrompt: string;
  rewritePrompt: string;
  /** The primary model, then the fallbacks. */
  models: string[];
  embeddingModel: string;
  chunker: number;
  /** Hash of the Worked examples the ingestion holds, which the retriever searches like any other chunk; absent without any. */
  workedExamples?: string;
  /** Retrieval and chunking settings, flattened (`retrieval.topK`, `corpus.chunkMaxTokens`): a config-only change shows up too. */
  settings: Record<string, unknown>;
}

type ItemVerdict = Verdict | 'ungraded';

/**
 * One benchmark run, `runs/<run>/benchmark.json`. It holds scores, versions and item ids, never question text or page paths, so the
 * history can be read and summarized without the private set.
 */
interface BenchmarkRecord {
  run: string;
  startedAt: string;
  updatedAt: string;
  questionSet: QuestionSetIdentity;
  versions: EngineVersions;
  retrieval: {
    k: number;
    overall: HitStats;
    byKind: Record<string, HitStats>;
    byQuery: VariantReport['byQuery'];
    servedHitRate?: number;
    notCovered: { items: number; belowFloor: number; rate?: number };
    notMeasurable: string[];
    items: { id: string; hit: boolean; rank?: number }[];
    notCoveredItems: { id: string; belowFloor: boolean }[];
  };
  answers?: { answered: number; pending: number };
  /** Added by `score` from the graded sheet; absent until then. */
  correctness?: Omit<CorrectnessScore, 'notCovered' | 'unrecognized' | 'judgeAgreement'> & {
    notCovered: { items: number; refused: number; rate?: number };
    items: { id: string; verdict: ItemVerdict }[];
    notCoveredItems: { id: string; refused: boolean }[];
  };
}

interface CreateRecordInput {
  run: string;
  questionSet: QuestionSetIdentity;
  versions: EngineVersions;
  /** The variant that runs the engine as configured. */
  retrieval: VariantReport;
  now: Date;
}

function questionSetName(file: string): string {
  return path.basename(file, path.extname(file));
}

function createRecord(input: CreateRecordInput): BenchmarkRecord {
  const { retrieval } = input;
  const stamp = input.now.toISOString();
  return {
    run: input.run,
    startedAt: stamp,
    updatedAt: stamp,
    questionSet: input.questionSet,
    versions: input.versions,
    retrieval: {
      k: retrieval.k,
      overall: retrieval.overall,
      byKind: retrieval.byKind,
      byQuery: retrieval.byQuery,
      ...(retrieval.servedHitRate !== undefined ? { servedHitRate: retrieval.servedHitRate } : {}),
      notCovered: { items: retrieval.notCovered.items, belowFloor: retrieval.notCovered.belowFloor, rate: retrieval.notCovered.rate },
      notMeasurable: retrieval.skipped.map((entry) => entry.id),
      items: retrieval.results.map((result) => ({ id: result.id, hit: result.hit, ...(result.rank !== undefined ? { rank: result.rank } : {}) })),
      notCoveredItems: retrieval.notCovered.results,
    },
  };
}

function withAnswers(record: BenchmarkRecord, answers: { answered: number; pending: number }, now: Date): BenchmarkRecord {
  return { ...record, answers, updatedAt: now.toISOString() };
}

function withCorrectness(record: BenchmarkRecord, score: CorrectnessScore, rows: readonly SheetRow[], now: Date): BenchmarkRecord {
  const { notCovered } = score;
  return {
    ...record,
    updatedAt: now.toISOString(),
    correctness: {
      total: score.total,
      correct: score.correct,
      partial: score.partial,
      incorrect: score.incorrect,
      ungraded: score.ungraded,
      graded: score.graded,
      correctRate: score.correctRate,
      lenientRate: score.lenientRate,
      complete: score.complete,
      verdict: score.verdict,
      byKind: score.byKind,
      wronglyRefused: score.wronglyRefused,
      notCovered: { items: notCovered.items, refused: notCovered.refused, rate: notCovered.rate },
      items: rows
        .filter((row) => row.expected.trim() !== 'not_covered')
        .map((row) => ({ id: row.id, verdict: normalizeVerdict(row.verdict) ?? 'ungraded' })),
      notCoveredItems: notCovered.results,
    },
  };
}

const short = (value: string): string => value.slice(0, SHORT_VERSION_LENGTH);

const VERSION_FIELDS: { key: Exclude<keyof EngineVersions, 'settings'>; label: string; show: (value: EngineVersions) => string | undefined }[] = [
  { key: 'engine', label: 'engine', show: (v) => v.engine },
  { key: 'commit', label: 'commit', show: (v) => v.commit },
  { key: 'corpus', label: 'Corpus', show: (v) => short(v.corpus) },
  { key: 'answerPrompt', label: 'answer prompt', show: (v) => v.answerPrompt },
  { key: 'rewritePrompt', label: 'rewrite prompt', show: (v) => v.rewritePrompt },
  { key: 'models', label: 'models', show: (v) => v.models.join(' > ') },
  { key: 'embeddingModel', label: 'embedding model', show: (v) => v.embeddingModel },
  { key: 'chunker', label: 'chunker', show: (v) => String(v.chunker) },
  { key: 'workedExamples', label: 'Worked examples', show: (v) => (v.workedExamples !== undefined ? short(v.workedExamples) : undefined) },
];

const NONE = '(none)';
/** `YYYY-MM-DD` of an ISO timestamp. */
const DATE_LENGTH = 10;
/** The last run is compared with the one before it. */
const COMPARED = 2;
/** `100.0%`, the widest rate. */
const RATE_WIDTH = 6;

/** Every version and setting that differs, as `label old → new`, in a fixed order. */
function versionChanges(previous: EngineVersions, next: EngineVersions): string[] {
  const changes: string[] = [];
  for (const field of VERSION_FIELDS) {
    const before = field.show(previous);
    const after = field.show(next);
    if (before !== after) {
      changes.push(`${field.label} ${before ?? NONE} → ${after ?? NONE}`);
    }
  }
  const keys = [...new Set([...Object.keys(previous.settings), ...Object.keys(next.settings)])];
  for (const key of keys) {
    const before = previous.settings[key];
    const after = next.settings[key];
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push(`${key} ${before === undefined ? NONE : JSON.stringify(before)} → ${after === undefined ? NONE : JSON.stringify(after)}`);
    }
  }
  return changes;
}

/** Why a run cannot be resumed: answers given under other versions or over another set would mix two engines in one result. */
function resumeProblems(record: BenchmarkRecord, questionSet: QuestionSetIdentity, versions: EngineVersions): string[] {
  const problems: string[] = [];
  if (record.questionSet.hash !== questionSet.hash || record.questionSet.name !== questionSet.name) {
    problems.push(`the question set changed (${short(record.questionSet.hash)} → ${short(questionSet.hash)})`);
  }
  return [...problems, ...versionChanges(record.versions, versions)];
}

/** The runs over one question set at one content hash, oldest first. */
interface Trend {
  name: string;
  hash: string;
  items: number;
  runs: BenchmarkRecord[];
}

function groupTrends(records: readonly BenchmarkRecord[]): Trend[] {
  const trends = new Map<string, Trend>();
  for (const record of records) {
    const key = `${record.questionSet.name}\u0000${record.questionSet.hash}`;
    const trend = trends.get(key) ?? { name: record.questionSet.name, hash: record.questionSet.hash, items: record.questionSet.items, runs: [] };
    trend.runs.push(record);
    trends.set(key, trend);
  }
  const sorted = [...trends.values()].map((trend) => ({ ...trend, runs: [...trend.runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt)) }));
  return sorted.sort((a, b) => a.name.localeCompare(b.name) || (a.runs[0]?.startedAt ?? '').localeCompare(b.runs[0]?.startedAt ?? ''));
}

interface MetricChange {
  metric: string;
  previous?: number;
  last?: number;
  delta?: number;
}

interface RunComparison {
  previous: string;
  last: string;
  versionChanges: string[];
  metrics: MetricChange[];
  retrieval: { toMiss: string[]; toHit: string[] };
  /** not_covered items that crossed the relevance floor: above it they reach the LLM. */
  floor: { nowAbove: string[]; nowBelow: string[] };
  /** Human verdicts that changed; an ungraded side is not a change. */
  verdicts: { id: string; from: Verdict; to: Verdict }[];
  refusals: { nowAnswered: string[]; nowRefused: string[] };
}

function kindsOf(records: readonly BenchmarkRecord[]): string[] {
  const present = new Set(records.flatMap((record) => Object.keys(record.retrieval.byKind)));
  const known: readonly string[] = KINDS;
  return [...KINDS.filter((kind) => present.has(kind)), ...[...present].filter((kind) => !known.includes(kind)).sort()];
}

function metricsOf(record: BenchmarkRecord, kinds: readonly string[]): Map<string, number | undefined> {
  const { retrieval, correctness } = record;
  const hit = `hit@${retrieval.k}`;
  return new Map<string, number | undefined>([
    [hit, retrieval.overall.rate],
    ...kinds.map((kind): [string, number | undefined] => [`${hit} ${kind}`, retrieval.byKind[kind]?.rate]),
    [`${hit} searched with the question`, retrieval.byQuery.question.rate],
    [`${hit} searched with searchQueryEn`, retrieval.byQuery.searchQueryEn.rate],
    ['not_covered under the floor', retrieval.notCovered.rate],
    ['correct', correctness?.correctRate],
    ['correct (lenient)', correctness?.lenientRate],
    ['not_covered refused', correctness?.notCovered.rate],
  ]);
}

function flips<T extends { id: string }>(previous: readonly T[], last: readonly T[], value: (entry: T) => boolean): { on: string[]; off: string[] } {
  const before = new Map(previous.map((entry) => [entry.id, value(entry)]));
  const on: string[] = [];
  const off: string[] = [];
  for (const entry of last) {
    const was = before.get(entry.id);
    if (was === undefined || was === value(entry)) {
      continue;
    }
    (value(entry) ? on : off).push(entry.id);
  }
  return { on, off };
}

function compareRuns(previous: BenchmarkRecord, last: BenchmarkRecord): RunComparison {
  const kinds = kindsOf([previous, last]);
  const before = metricsOf(previous, kinds);
  const metrics = [...metricsOf(last, kinds).entries()].map(([metric, value]): MetricChange => {
    const old = before.get(metric);
    return {
      metric,
      ...(old !== undefined ? { previous: old } : {}),
      ...(value !== undefined ? { last: value } : {}),
      ...(old !== undefined && value !== undefined ? { delta: value - old } : {}),
    };
  });
  const hits = flips(previous.retrieval.items, last.retrieval.items, (entry) => entry.hit);
  const floor = flips(previous.retrieval.notCoveredItems, last.retrieval.notCoveredItems, (entry) => entry.belowFloor);
  const refusals = flips(previous.correctness?.notCoveredItems ?? [], last.correctness?.notCoveredItems ?? [], (entry) => entry.refused);
  const oldVerdicts = new Map((previous.correctness?.items ?? []).map((entry) => [entry.id, entry.verdict]));
  const verdicts = (last.correctness?.items ?? []).flatMap((entry) => {
    const from = oldVerdicts.get(entry.id);
    return from === undefined || from === 'ungraded' || entry.verdict === 'ungraded' || from === entry.verdict
      ? []
      : [{ id: entry.id, from, to: entry.verdict }];
  });
  return {
    previous: previous.run,
    last: last.run,
    versionChanges: versionChanges(previous.versions, last.versions),
    metrics,
    retrieval: { toMiss: hits.off, toHit: hits.on },
    floor: { nowAbove: floor.off, nowBelow: floor.on },
    verdicts,
    refusals: { nowAnswered: refusals.off, nowRefused: refusals.on },
  };
}

function points(delta: number | undefined): string {
  if (delta === undefined) {
    return '';
  }
  const value = delta * PERCENT;
  return `${value >= 0 ? '+' : '-'}${Math.abs(value).toFixed(1)} pp`;
}

/** The correctness of a sheet that holds answers; a sheet scored before any answer exists counts as not scored. */
function scoredCorrectness(record: BenchmarkRecord): BenchmarkRecord['correctness'] {
  const { correctness } = record;
  return correctness !== undefined && correctness.total + correctness.notCovered.items > 0 ? correctness : undefined;
}

function correctCell(record: BenchmarkRecord): string {
  const correctness = scoredCorrectness(record);
  if (correctness === undefined) {
    return 'pending';
  }
  return `${percent(correctness.correctRate)}${correctness.total > correctness.graded ? '*' : ''}`;
}

function refusedCell(record: BenchmarkRecord): string {
  const correctness = scoredCorrectness(record);
  if (correctness === undefined) {
    return 'pending';
  }
  return correctness.notCovered.items === 0 ? '-' : `${correctness.notCovered.refused}/${correctness.notCovered.items}`;
}

function table(rows: readonly string[][]): string[] {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0))) ?? [];
  // the last column holds free text: no padding after it
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join('  '));
}

function describeVersions(versions: EngineVersions): string {
  const parts = [
    `engine ${versions.engine}${versions.commit !== undefined ? ` (${versions.commit})` : ''}`,
    `Corpus ${short(versions.corpus)}`,
    versions.answerPrompt,
    versions.rewritePrompt,
    `models ${versions.models.join(' > ')}`,
    `embedding ${versions.embeddingModel}`,
    `chunker ${versions.chunker}`,
    `Worked examples ${versions.workedExamples !== undefined ? short(versions.workedExamples) : NONE}`,
  ];
  return parts.join(', ');
}

function formatComparison(comparison: RunComparison): string[] {
  const lines = [`"${comparison.last}" vs "${comparison.previous}" (the run before it)`];
  lines.push(`  changed: ${comparison.versionChanges.length > 0 ? comparison.versionChanges.join('; ') : 'no version or setting'}`);
  const width = Math.max(...comparison.metrics.map((metric) => metric.metric.length));
  for (const metric of comparison.metrics) {
    if (metric.previous === undefined && metric.last === undefined) {
      continue;
    }
    lines.push(
      `  ${metric.metric.padEnd(width)}  ${percent(metric.previous).padStart(RATE_WIDTH)} → ${percent(metric.last).padStart(RATE_WIDTH)}  ${points(metric.delta)}`.trimEnd()
    );
  }
  const list = (label: string, ids: readonly string[]): void => {
    if (ids.length > 0) {
      lines.push(`  ${label}: ${ids.join(', ')}`);
    }
  };
  list('hit → miss', comparison.retrieval.toMiss);
  list('miss → hit', comparison.retrieval.toHit);
  list('not_covered now over the floor (reaches the LLM)', comparison.floor.nowAbove);
  list('not_covered now under the floor', comparison.floor.nowBelow);
  list(
    'verdict changes',
    comparison.verdicts.map((entry) => `${entry.id} ${entry.from} → ${entry.to}`)
  );
  list('not_covered now answered', comparison.refusals.nowAnswered);
  list('not_covered now refused', comparison.refusals.nowRefused);
  return lines;
}

/** The history of every question set: one table per set and hash, the last run compared with the one before it, and the versions. */
function formatHistory(trends: readonly Trend[]): string {
  if (trends.length === 0) {
    return 'No benchmark runs yet: run `npm run eval -- benchmark --run <name>` first.';
  }
  const blocks = trends.map((trend) => {
    const kinds = kindsOf(trend.runs);
    const k = trend.runs[0]?.retrieval.k ?? 0;
    const header = ['date', 'run', `hit@${k}`, ...kinds, 'correct', 'not_covered refused', 'changed since the run before'];
    const rows = trend.runs.map((record, index) => {
      const before = trend.runs[index - 1];
      const changes = before === undefined ? ['first run of this set'] : versionChanges(before.versions, record.versions);
      return [
        record.startedAt.slice(0, DATE_LENGTH),
        record.run,
        percent(record.retrieval.overall.rate),
        ...kinds.map((kind) => percent(record.retrieval.byKind[kind]?.rate)),
        correctCell(record),
        refusedCell(record),
        changes.length > 0 ? changes.join('; ') : 'nothing',
      ];
    });
    const lines = [
      `Question set ${trend.name} (hash ${short(trend.hash)}, ${trend.items} items), ${trend.runs.length} run${trend.runs.length === 1 ? '' : 's'}`,
      ...table([header, ...rows]),
    ];
    for (const record of trend.runs) {
      const correctness = scoredCorrectness(record);
      if (correctness !== undefined && correctness.total > correctness.graded) {
        lines.push(`* provisional: ${correctness.total - correctness.graded} of ${correctness.total} answers not graded yet (run "${record.run}")`);
      }
    }
    const [previous, last] = trend.runs.slice(-COMPARED);
    if (previous !== undefined && last !== undefined) {
      lines.push('', ...formatComparison(compareRuns(previous, last)));
    }
    lines.push('', 'Versions', ...trend.runs.map((record) => `  ${record.run}: ${describeVersions(record.versions)}`));
    return lines.join('\n');
  });
  return blocks.join('\n\n');
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * A Markdown summary of one trend for the team pages: scores and versions only. Item ids are left out too, so nothing in it points at
 * a question of the held-out set.
 */
function formatTeamSummary(trend: Trend): string {
  const kinds = kindsOf(trend.runs);
  const k = trend.runs[0]?.retrieval.k ?? 0;
  const header = ['Date', 'Run', 'Engine', 'Corpus', 'Prompts', 'Models', 'Embedding', `hit@${k}`, ...kinds, 'Correct', 'not_covered refused'];
  const rows = trend.runs.map((record) => [
    record.startedAt.slice(0, DATE_LENGTH),
    record.run,
    `${record.versions.engine}${record.versions.commit !== undefined ? ` (${record.versions.commit})` : ''}`,
    short(record.versions.corpus),
    `${record.versions.answerPrompt}, ${record.versions.rewritePrompt}`,
    record.versions.models.join(' > '),
    record.versions.embeddingModel,
    percent(record.retrieval.overall.rate),
    ...kinds.map((kind) => percent(record.retrieval.byKind[kind]?.rate)),
    correctCell(record),
    refusedCell(record),
  ]);
  const markdownRow = (cells: readonly string[]): string => `| ${cells.map((cell) => cell.replace(/\|/g, '\\|')).join(' | ')} |`;
  const lines = [
    `Question set ${trend.name} (${short(trend.hash)}, ${trend.items} items)`,
    '',
    markdownRow(header),
    markdownRow(header.map(() => '---')),
    ...rows.map(markdownRow),
  ];
  if (trend.runs.some((record) => correctCell(record).endsWith('*'))) {
    lines.push('', '\\* provisional: not every answer is graded yet');
  }
  const [previous, last] = trend.runs.slice(-COMPARED);
  if (previous !== undefined && last !== undefined) {
    const comparison = compareRuns(previous, last);
    const metric = (name: string): MetricChange | undefined => comparison.metrics.find((entry) => entry.metric === name);
    const hit = metric(`hit@${k}`);
    const parts = [
      `hit@${k} ${percent(hit?.last)} (${points(hit?.delta) || 'n/a'}): ${plural(comparison.retrieval.toMiss.length, 'item')} hit → miss, ${comparison.retrieval.toHit.length} miss → hit`,
    ];
    const correct = metric('correct');
    if (correct?.last !== undefined) {
      parts.push(`correct ${percent(correct.last)} (${points(correct.delta) || 'n/a'}): ${plural(comparison.verdicts.length, 'verdict')} changed`);
    }
    const refused = metric('not_covered refused');
    if (refused?.last !== undefined) {
      parts.push(`not_covered refused ${percent(refused.last)} (${points(refused.delta) || 'n/a'})`);
    }
    lines.push('', `${last.run} vs ${previous.run}: ${parts.join('; ')}`);
    lines.push(`Changed: ${comparison.versionChanges.length > 0 ? comparison.versionChanges.join('; ') : 'no version or setting'}`);
  }
  return lines.join('\n');
}

export {
  questionSetName,
  createRecord,
  withAnswers,
  withCorrectness,
  versionChanges,
  resumeProblems,
  groupTrends,
  compareRuns,
  formatHistory,
  formatTeamSummary,
};
export type { BenchmarkRecord, EngineVersions, QuestionSetIdentity, Trend, RunComparison, MetricChange, ItemVerdict };
