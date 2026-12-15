import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AnswerOutcome } from '@src/answering/events';
import type { Source } from '@src/retrieval/sources';
import type { SheetRow } from './gradingSheet';
import { DEFAULT_MAX_CONSECUTIVE_ERRORS, isUnavailable, Pacer, type PacingOptions } from './pacing';
import type { SeedItem } from './seedSet';
import type { UsageLedger } from './usageLedger';

type EvalMode = 'scored' | 'dev';

interface JudgeResult {
  verdict: string;
  reason: string;
}

/** What the answer pipeline produced for one Seed set item. */
interface AnswerRecord {
  id: string;
  kind: string;
  language: string;
  question: string;
  answer: string;
  outcome: AnswerOutcome | 'error';
  errorCode?: string;
  /** The sources the answer cites, built by the server from the retrieved passages. */
  citations: Source[];
  /** The page paths of every source offered to the LLM, in order. */
  retrievedPages: string[];
  expectedPages: string[];
  answerPoints: string[];
  /** Whether an expected page was among the retrieved pages. */
  expectedPageRetrieved: boolean;
  /** LLM requests this item cost (cache hits are free); filled in by the runner. */
  llmCalls: number;
  promptVersion: string;
  corpusVersion?: string;
  mode: EvalMode;
  answeredAt: string;
  judge?: JudgeResult;
  /** The judge was asked and its reply was unusable (or its request failed); the item is left for the human alone. */
  judgeError?: boolean;
}

type AnswerOne = (item: SeedItem) => Promise<Omit<AnswerRecord, 'llmCalls' | 'judge'>>;
type Judge = (record: AnswerRecord, item: SeedItem) => Promise<JudgeResult>;

async function readAnswers(file: string): Promise<AnswerRecord[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const latest = new Map<string, AnswerRecord>();
  for (const line of text.split('\n')) {
    if (line.trim() !== '') {
      const record = JSON.parse(line) as AnswerRecord;
      // a retried item appends a new line: the last one wins
      latest.set(record.id, record);
    }
  }
  return [...latest.values()];
}

async function appendAnswer(file: string, record: AnswerRecord): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(record)}\n`, 'utf-8');
}

interface AnswerEvalOptions {
  /** Index of the first Seed set item of this run. */
  offset?: number;
  /** How many Seed set items from `offset` this run covers (all by default). */
  limit?: number;
  /** Continue a run: items already answered (not errors) are skipped. Required when answers already exist. */
  resume: boolean;
  /** LLM requests one item may need; default 1, 2 for non-English items (the rewrite call), plus 1 with the judge. */
  callsPerItem?: number;
  /** Stop after this many errors in a row (the provider is probably out of quota). */
  maxConsecutiveErrors?: number;
  pacing?: PacingOptions;
  onProgress?: (message: string) => void;
}

/** `daily_budget`: the engine's daily token budget (`services.limits.dailyTokenBudget`) of the schema the run uses is used up. */
type StopReason = 'finished' | 'daily_cap' | 'daily_budget' | 'errors';

interface AnswerEvalSummary {
  /** Items in this run's window. */
  window: number;
  /** Answered in this run. */
  completed: number;
  /** Answered earlier, but the judge failed or had not run: judged now. */
  rejudged: number;
  /** Skipped because an earlier run answered them. */
  alreadyDone: number;
  /** In the window, not answered yet (continue with --resume, tomorrow if the cap was reached). */
  pending: number;
  /** Of `pending`: items this run left because the LLM stayed unavailable after the retries. */
  unavailable: number;
  stoppedBy: StopReason;
  usedToday: number;
  remainingToday: number;
}

interface AnswerEvalDeps {
  items: readonly SeedItem[];
  answerOne: AnswerOne;
  judge?: Judge;
  ledger: UsageLedger;
  answersFile: string;
}

/** A non-English item also costs the rewrite request. */
const NON_ENGLISH_CALLS = 2;

/** A not_covered item is scored from its outcome: the judge has nothing to grade. */
function judges(item: SeedItem, judge: Judge | undefined): judge is Judge {
  return judge !== undefined && item.expected === 'answer';
}

function callsNeeded(item: SeedItem, options: AnswerEvalOptions, judging: boolean): number {
  const base = options.callsPerItem ?? (item.language.toLowerCase().startsWith('en') ? 1 : NON_ENGLISH_CALLS);
  return base + (judging ? 1 : 0);
}

/**
 * Runs the answer pipeline over a window of the Seed set within the daily request cap. Every item is checked against the remaining
 * budget before it starts (an item may cost more than one request: the rewrite call, the judge), so a run stops cleanly at the cap and
 * `--resume` continues the next day. Each answer is appended to `answers.jsonl` as soon as it is done.
 */
async function runAnswerEval(deps: AnswerEvalDeps, options: AnswerEvalOptions): Promise<AnswerEvalSummary> {
  const { items, answerOne, judge, ledger, answersFile } = deps;
  const previous = await readAnswers(answersFile);
  if (previous.length > 0 && !options.resume) {
    throw new Error(`${answersFile} already has answers: pass --resume to continue that run, or choose another --run name`);
  }
  const done = new Map(previous.filter((record) => record.outcome !== 'error').map((record) => [record.id, record]));
  const pacer = new Pacer(options.pacing, options.onProgress);

  const offset = options.offset ?? 0;
  const window = items.slice(offset, options.limit !== undefined ? offset + options.limit : undefined);
  const maxErrors = options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
  const summary: AnswerEvalSummary = {
    window: window.length,
    completed: 0,
    rejudged: 0,
    alreadyDone: 0,
    pending: 0,
    unavailable: 0,
    stoppedBy: 'finished',
    usedToday: ledger.usedToday(),
    remainingToday: ledger.remaining(),
  };

  // a function, so the flag is read afresh after every request (it is set by the ledger from inside the model)
  const capReached = (): boolean => ledger.capReached;

  async function rejudge(record: AnswerRecord, item: SeedItem): Promise<void> {
    if (summary.stoppedBy !== 'finished' || ledger.remaining() < 1) {
      if (summary.stoppedBy === 'finished') {
        summary.stoppedBy = 'daily_cap';
      }
      return;
    }
    await pacer.beforeItem();
    ledger.resetCapFlag();
    const before = ledger.usedToday();
    const judged = await runJudge(record, item);
    if (capReached()) {
      summary.stoppedBy = 'daily_cap';
    }
    // the new result replaces the old one, a stale judgeError included
    await appendAnswer(answersFile, {
      ...record,
      judge: judged.judge,
      judgeError: judged.judgeError,
      llmCalls: record.llmCalls + ledger.usedToday() - before,
    });
    summary.rejudged++;
    options.onProgress?.(`${item.id}: judged now, ${judged.judge === undefined ? 'the judge failed again' : 'ok'}`);
  }

  async function runJudge(record: AnswerRecord, item: SeedItem): Promise<Partial<AnswerRecord>> {
    try {
      return { judge: await (judge as Judge)(record, item) };
    } catch {
      // an unusable judge answer leaves the item for the human alone, but the request was sent and is counted
      return { judgeError: true };
    }
  }

  let consecutiveErrors = 0;
  for (const item of window) {
    const earlier = done.get(item.id);
    if (earlier !== undefined) {
      summary.alreadyDone++;
      if (judges(item, judge) && earlier.outcome === 'answered' && earlier.judge === undefined) {
        // answered before, but its judge request failed (or was never made): judge it now, within the cap
        await rejudge(earlier, item);
      }
      continue;
    }
    if (summary.stoppedBy !== 'finished') {
      summary.pending++;
      continue;
    }
    const calls = callsNeeded(item, options, judges(item, judge));
    if (ledger.remaining() < calls) {
      summary.stoppedBy = 'daily_cap';
      summary.pending++;
      continue;
    }

    await pacer.beforeItem();
    ledger.resetCapFlag();
    const before = ledger.usedToday();
    const produced = await pacer.answer(
      item.id,
      async () => answerOne(item),
      () => !ledger.capReached && ledger.remaining() >= calls
    );
    if (ledger.capReached) {
      // the item was cut off by the cap: it is not recorded, so --resume answers it again
      summary.stoppedBy = 'daily_cap';
      summary.pending++;
      continue;
    }
    if (produced.errorCode === 'budget_exhausted') {
      // refused before any LLM call by the engine's daily token budget: not an answer, --resume answers it after the UTC midnight
      summary.stoppedBy = 'daily_budget';
      summary.pending++;
      continue;
    }
    if (isUnavailable(produced)) {
      summary.pending++;
      summary.unavailable++;
      options.onProgress?.(`${item.id}: the LLM stayed unavailable, left pending for --resume`);
      consecutiveErrors++;
      if (consecutiveErrors >= maxErrors) {
        summary.stoppedBy = 'errors';
      }
      continue;
    }

    // the failed attempts are real requests too
    let record: AnswerRecord = { ...produced, llmCalls: ledger.usedToday() - before };
    if (judges(item, judge) && record.outcome === 'answered') {
      const judged = await runJudge(record, item);
      record = { ...record, ...judged, llmCalls: ledger.usedToday() - before };
      if (capReached()) {
        // the judge request was refused by the cap: --resume judges this item again
        summary.stoppedBy = 'daily_cap';
      }
    }
    await appendAnswer(answersFile, record);
    summary.completed++;
    options.onProgress?.(`${item.id}: ${record.outcome}, ${record.llmCalls} LLM request(s)`);

    consecutiveErrors = record.outcome === 'error' ? consecutiveErrors + 1 : 0;
    if (consecutiveErrors >= maxErrors) {
      summary.stoppedBy = 'errors';
    }
  }

  summary.usedToday = ledger.usedToday();
  summary.remainingToday = ledger.remaining();
  return summary;
}

function formatSummary(summary: AnswerEvalSummary, dailyCap: number): string {
  const lines = [
    `Answered ${summary.completed} of ${summary.window} items in this run (${summary.alreadyDone} already done, ${summary.pending} pending).`,
    ...(summary.unavailable > 0
      ? [`${summary.unavailable} pending item(s) got no answer: the LLM stayed unavailable after the retries; --resume answers them.`]
      : []),
    ...(summary.rejudged > 0 ? [`Judged ${summary.rejudged} earlier answer(s) whose judge had failed.`] : []),
    `LLM requests today: ${summary.usedToday}/${dailyCap}, ${summary.remainingToday} left.`,
  ];
  if (summary.stoppedBy === 'daily_cap' && summary.pending > 0) {
    lines.push('Stopped at the daily request cap: continue tomorrow with the same command plus --resume.');
  } else if (summary.stoppedBy === 'daily_budget' && summary.pending > 0) {
    lines.push(
      "Stopped at the engine's daily token budget (LIMITS_DAILY_TOKEN_BUDGET): continue after the UTC midnight with the same command plus --resume."
    );
  } else if (summary.stoppedBy === 'errors') {
    lines.push(
      'Stopped after repeated LLM errors (quota or outage?): fix that, then continue with --resume (errored and pending items are retried).'
    );
  }
  return lines.join('\n');
}

function citationText(citations: readonly Source[]): string {
  return citations
    .map((source) => `[${source.id}] ${source.title}${source.section !== undefined ? ` > ${source.section}` : ''} (${source.url})`)
    .join('\n');
}

/** The grading sheet rows for the answers, in Seed set order; the verdict and notes columns are empty. */
function buildSheetRows(records: readonly AnswerRecord[], order: readonly SeedItem[]): SheetRow[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  return order.flatMap((item) => {
    const record = byId.get(item.id);
    // not an answer to grade: older runs recorded it, --resume answers it
    if (record === undefined || isUnavailable(record)) {
      return [];
    }
    return [
      {
        id: record.id,
        kind: record.kind,
        expected: item.expected,
        language: record.language,
        question: record.question,
        answer: record.outcome === 'error' ? `(no answer: ${record.errorCode ?? 'error'})` : record.answer,
        citations: citationText(record.citations),
        outcome: record.outcome,
        answerPoints: record.answerPoints.join('\n'),
        verdict: '',
        notes: '',
        judgeVerdict: record.judge?.verdict ?? '',
        judgeReason: record.judge?.reason ?? (record.judgeError === true ? '(the judge failed)' : ''),
      },
    ];
  });
}

export { runAnswerEval, readAnswers, appendAnswer, buildSheetRows, formatSummary };
export type { AnswerRecord, AnswerOne, Judge, JudgeResult, AnswerEvalOptions, AnswerEvalSummary, EvalMode };
