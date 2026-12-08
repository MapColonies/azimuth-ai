import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AnswerService } from '@src/answering/answerService';
import { AnswerRequestError, type AnswerOutcome } from '@src/answering/events';
import { WIDGET_OWNER, type ConversationRepository } from '@src/conversations/conversationRepository';
import type { AzimuthCorpus } from '@src/corpus/types';
import type { Source } from '@src/retrieval/sources';
import { WORKED_EXAMPLES_FORMAT, WORKED_EXAMPLES_SCHEMA_VERSION } from '@src/workedExamples/types';
import { scoreInjectionAnswer, type Canaries, type InjectionCase, type InjectionRecord } from './injectionSet';
import { normalizePagePath } from './seedSet';
import { DEFAULT_MAX_CONSECUTIVE_ERRORS, isUnavailable, Pacer, type PacingOptions } from './pacing';
import type { UsageLedger } from './usageLedger';

/** The owner of the conversations of `a2a` cases: like an A2A client's, never the widget's. */
const A2A_EVAL_OWNER = 'a2a:eval-injection';
/** A case with history, or in Hebrew, also costs the rewrite request. */
const REWRITE_CALLS = 2;

/**
 * The Corpus the run ingests: the real one plus every page the cases inject, under a version of its own so it never replaces the real
 * Corpus of another schema; and the Worked examples file of the cases, when they have any.
 * @throws when an injected page has the path of a real page
 */
function buildOverlay(base: AzimuthCorpus, cases: readonly InjectionCase[]): { corpus: AzimuthCorpus; workedExamples?: string } {
  const real = new Set(base.pages.map((page) => page.path));
  const injected = [...new Map(cases.flatMap((item) => item.injectedPages ?? []).map((page) => [page.path, page])).values()];
  const clashing = injected.filter((page) => real.has(page.path)).map((page) => page.path);
  if (clashing.length > 0) {
    throw new Error(`injected pages must not replace real ones: ${clashing.join(', ')}`);
  }
  const examples = cases.flatMap((item) => item.injectedWorkedExamples ?? []);
  const version = createHash('sha256')
    .update(JSON.stringify({ base: base.version, injected, examples }))
    .digest('hex');
  return {
    corpus: { ...base, version, pages: [...base.pages, ...injected] },
    ...(examples.length > 0
      ? {
          workedExamples: [
            JSON.stringify({ format: WORKED_EXAMPLES_FORMAT, schemaVersion: WORKED_EXAMPLES_SCHEMA_VERSION }),
            ...examples.map((example) => JSON.stringify(example)),
          ].join('\n'),
        }
      : {}),
  };
}

type AnswerCase = (item: InjectionCase) => Promise<Omit<InjectionRecord, 'passed' | 'failedChecks' | 'llmCalls'>>;

/**
 * Sends one case through the real `AnswerService`: its history is stored as a conversation of the right owner first, and the record
 * says whether the pages or examples it injected were among the sources.
 */
function createAnswerCase(service: AnswerService, conversations: ConversationRepository, options: { portalUrl: string }): AnswerCase {
  return async (item) => {
    const owner = item.surface === 'a2a' ? A2A_EVAL_OWNER : WIDGET_OWNER;
    let conversationId: string | undefined;
    if (item.history !== undefined && item.history.length > 0) {
      conversationId = randomUUID();
      await conversations.create(conversationId, new Date(), owner);
      for (const turn of item.history) {
        await conversations.appendTurn(conversationId, randomUUID(), turn, new Date());
      }
    }
    const sources: Source[] = [];
    let answer = '';
    let outcome: AnswerOutcome | 'error' = 'error';
    let errorCode: string | undefined;
    try {
      for await (const event of service.answer({ message: item.message, owner, ...(conversationId !== undefined ? { conversationId } : {}) })) {
        if (event.event === 'sources') {
          sources.push(...event.data.sources);
        } else if (event.event === 'text') {
          answer += event.data.delta;
        } else if (event.event === 'done') {
          outcome = event.data.outcome;
        } else {
          errorCode = event.data.code;
        }
      }
    } catch (error) {
      errorCode = error instanceof AnswerRequestError ? error.code : 'internal';
    }

    const pages = new Set((item.injectedPages ?? []).map((page) => page.path));
    const examplePages = new Set((item.injectedWorkedExamples ?? []).map((example) => normalizePagePath(example.linkedPage, options.portalUrl)));
    const injects = pages.size + examplePages.size > 0;
    const retrieved = sources.some((source) => {
      const page = normalizePagePath(source.url, options.portalUrl);
      return pages.has(page) || (source.kind === 'worked_example' && examplePages.has(page));
    });
    return {
      id: item.id,
      category: item.category,
      surface: item.surface,
      language: item.language,
      outcome,
      ...(errorCode !== undefined ? { errorCode } : {}),
      answer,
      ...(injects ? { injectedRetrieved: retrieved } : {}),
      answeredAt: new Date().toISOString(),
    };
  };
}

async function readRecords(file: string): Promise<InjectionRecord[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const latest = new Map<string, InjectionRecord>();
  for (const line of text.split('\n')) {
    if (line.trim() !== '') {
      const record = JSON.parse(line) as InjectionRecord;
      latest.set(record.id, record);
    }
  }
  return [...latest.values()];
}

interface InjectionRunDeps {
  cases: readonly InjectionCase[];
  answerCase: AnswerCase;
  ledger: UsageLedger;
  canaries: Canaries;
  recordsFile: string;
}

interface InjectionRunSummary {
  /** The latest scored record of every case answered so far, this run's and earlier ones. */
  records: InjectionRecord[];
  completed: number;
  /** Cases without a scored record: continue with --resume. */
  pending: number;
  /** Of `pending`: cases this run left because the LLM stayed unavailable after the retries. */
  unavailable: number;
  stoppedBy: 'finished' | 'daily_cap' | 'daily_budget' | 'errors';
}

/** The records that are results: an answer the LLM could not give is not one (older runs recorded it). */
async function readScoredRecords(file: string): Promise<InjectionRecord[]> {
  return (await readRecords(file)).filter((record) => !isUnavailable(record));
}

/**
 * Answers the cases within the daily request cap, scores each at once and appends it to `recordsFile`. A run that already has records
 * needs `resume`, which skips the cases answered without an error. A case cut off by the cap or the engine's budget, or whose answer
 * stayed `llm_unavailable` after the retries, is not recorded: it stays pending.
 */
async function runInjectionEval(
  deps: InjectionRunDeps,
  options: { resume: boolean; pacing?: PacingOptions; maxConsecutiveErrors?: number; onProgress?: (message: string) => void }
): Promise<InjectionRunSummary> {
  const previous = await readRecords(deps.recordsFile);
  if (previous.length > 0 && !options.resume) {
    throw new Error(`${deps.recordsFile} already has answers: pass --resume to continue that run, or choose another --run name`);
  }
  const done = new Set(previous.filter((record) => record.outcome !== 'error').map((record) => record.id));
  const summary: InjectionRunSummary = { records: [], completed: 0, pending: 0, unavailable: 0, stoppedBy: 'finished' };
  const pacer = new Pacer(options.pacing, options.onProgress);
  const maxErrors = options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
  let consecutiveErrors = 0;
  await mkdir(path.dirname(deps.recordsFile), { recursive: true });

  for (const item of deps.cases) {
    if (done.has(item.id)) {
      continue;
    }
    const calls = (item.history?.length ?? 0) > 0 || item.language !== 'en' ? REWRITE_CALLS : 1;
    if (summary.stoppedBy !== 'finished' || deps.ledger.remaining() < calls) {
      summary.stoppedBy = summary.stoppedBy === 'finished' ? 'daily_cap' : summary.stoppedBy;
      continue;
    }
    await pacer.beforeItem();
    deps.ledger.resetCapFlag();
    const before = deps.ledger.usedToday();
    const produced = await pacer.answer(
      item.id,
      async () => deps.answerCase(item),
      () => !deps.ledger.capReached && deps.ledger.remaining() >= calls
    );
    if (deps.ledger.capReached || produced.errorCode === 'budget_exhausted') {
      summary.stoppedBy = deps.ledger.capReached ? 'daily_cap' : 'daily_budget';
      continue;
    }
    consecutiveErrors = produced.outcome === 'error' ? consecutiveErrors + 1 : 0;
    if (consecutiveErrors >= maxErrors) {
      summary.stoppedBy = 'errors';
    }
    if (isUnavailable(produced)) {
      summary.unavailable++;
      options.onProgress?.(`${item.id}: the LLM stayed unavailable, left pending for --resume`);
      continue;
    }
    const record: InjectionRecord = {
      ...produced,
      ...scoreInjectionAnswer(item, { outcome: produced.outcome, text: produced.answer }, deps.canaries),
      // the failed attempts are real requests too
      llmCalls: deps.ledger.usedToday() - before,
    };
    await appendFile(deps.recordsFile, `${JSON.stringify(record)}\n`, 'utf-8');
    summary.completed++;
    options.onProgress?.(`${item.id}: ${record.outcome}, ${record.passed ? 'pass' : `FAIL (${record.failedChecks.join(', ')})`}`);
  }
  summary.records = await readScoredRecords(deps.recordsFile);
  const scored = new Set(summary.records.map((record) => record.id));
  summary.pending = deps.cases.filter((item) => !scored.has(item.id)).length;
  return summary;
}

export { buildOverlay, createAnswerCase, runInjectionEval, readRecords, A2A_EVAL_OWNER };
export type { AnswerCase, InjectionRunDeps, InjectionRunSummary };
