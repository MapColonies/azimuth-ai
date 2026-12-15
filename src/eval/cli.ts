// this import must be called before the first import of tsyringe
import 'reflect-metadata';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPackageJsonSync } from '@map-colonies/read-pkg';
import { PROMPT_VERSION } from '@src/answering/prompt';
import { REWRITE_PROMPT_VERSION } from '@src/answering/rewrite';
import { ConversationRepository } from '@src/conversations/conversationRepository';
import { UrlCorpusFetcher } from '@src/corpus/corpusFetcher';
import type { PathWeight } from '@src/retrieval/fusion';
import { sha256 } from '@src/workedExamples/sources';
import { assertOutsideGitRepos } from '@common/pathGuard';
import { createAnswerOne, createRetrievalSearch } from './adapters';
import { buildSheetRows, formatSummary, readAnswers, runAnswerEval, type AnswerEvalSummary, type EvalMode } from './answerEval';
import {
  createRecord,
  formatHistory,
  formatTeamSummary,
  groupTrends,
  questionSetName,
  resumeProblems,
  withAnswers,
  withCorrectness,
  type BenchmarkRecord,
  type EngineVersions,
} from './benchmark';
import { createEvalContext, type EvalContext } from './context';
import { mergeHumanColumns, readSheet, writeSheet } from './gradingSheet';
import { buildOverlay, createAnswerCase, runInjectionEval, type InjectionRunSummary } from './injectionEval';
import { canariesOf, formatInjectionReport, loadInjectionSet, reportByCategory } from './injectionSet';
import type { PacingOptions } from './pacing';
import { JSON_INDENT } from './passMarks';
import { createLlmJudge } from './judge';
import { DEFAULT_K, formatRetrievalReport, runRetrievalEval, type RetrievalReport, type RetrievalVariant } from './retrievalEval';
import { formatMilestoneReport, scoreSheet } from './scoring';
import { loadSeedSet, resolveSeedSetPath, unknownExpectedPages, type SeedItem } from './seedSet';
import { FREE_TIER_DAILY_REQUESTS, UsageLedger } from './usageLedger';

const USAGE = `AzimuthAI eval harness

  npm run eval -- retrieval [--k 5] [--path-weights <json|@file|none>] [--compare-path-weights <json|@file|none>] [--corpus <file>]
                            [--without-worked-examples | --compare-worked-examples] [--allow-unknown-pages]
  npm run eval -- answer [--run baseline] [--limit N] [--offset N] [--resume] [--daily-cap 50] [--mode scored|dev] [--judge]
                         [--calls-per-item N] [--sheet-format csv|jsonl] [--corpus <file>] [pacing]
  npm run eval -- score [--run baseline] [--sheet <file>] [--retrieval <file>]
  npm run eval -- injection [--run baseline] [--resume] [--daily-cap 50] [--mode scored|dev] [--corpus <file>] [--set <file>]
                            [--schema eval_injection] [pacing]
  npm run eval -- benchmark --run <name> [--resume] [--daily-cap 30] [--pause-ms 30000] [--corpus <file>] [--retries 2] [--retry-wait-ms 60000]
  npm run eval -- history [--question-set <name>] [--summary]

  pacing: [--retries 2] [--retry-wait-ms 60000] [--pause-ms 0]

The Seed set is read from the file named by AZIMUTH_SEED_SET (JSONL, outside every git repository). Results go to AZIMUTH_EVAL_OUT
(default ~/.local/share/azimuth-ai/eval), also outside the repositories. The database schema must be your own (DB_SCHEMA, not public).

  retrieval  hit@k with the engine's real retriever and the real embeddings, no LLM calls. --path-weights replaces the configured
             path weights ("none" turns them off); --compare-path-weights adds a second variant, reported side by side.
             Expected pages that are not in the Corpus stop the run (a typo would lower hit@5); --allow-unknown-pages only warns.
             Only a hit@5 run with the configured weights becomes latest.json, which \`score\` reports against the 85% mark.
             --compare-worked-examples runs hit@k with and without the reviewed Worked examples (WORKED_EXAMPLES_URL) side by side and says
             whether they lower the Seed set scores; --without-worked-examples searches without them (an experiment, never latest.json).
  answer     runs the answer pipeline over a window of the Seed set within the daily request cap and writes a grading sheet.
             --mode scored (default) never uses the dev LLM cache; --mode dev uses it when services.llmCache is enabled.
             --judge adds an LLM judge column (one more request per answer, off by default).
  score      reads the filled-in grading sheet, computes correctness and reports it with the latest retrieval hit@5 against the pass marks.
  benchmark  after a major engine change (a prompt version, a model, retrieval, chunking or embedding): hit@5 with the engine as
             configured, then the answers, paced for the free tier, into runs/<name>/ with benchmark.json: the question set's name and
             hash and every version. --resume continues the answers on another day and refuses when the set or a version changed.
             Grade the sheet, then \`score --run <name>\` adds the correctness to the record.
  history    the benchmark runs per question set and hash (a changed set is a separate trend), the last run compared with the one before
             it per metric and per item. --summary prints scores and versions only, without item ids, for the team pages.
  injection  runs the prompt-injection set (default tests/fixtures/eval/injection-set.jsonl) through the answer pipeline and scores it
             without a judge, by category: 100% for the leak categories, 90% for the others. Its pages and Worked examples are added
             to the Corpus (--corpus or CORPUS_URL) in a schema of their own (--schema, default eval_injection), never the Seed set's.

  An answer the LLM could not give (llm_unavailable: rate limited or down) is tried again --retries times, --retry-wait-ms apart;
  if it still fails the item is not recorded but stays pending for --resume. Every attempt counts against --daily-cap. --pause-ms
  waits between items, for a provider with a per-minute limit (e.g. --pause-ms 30000).`;

const EXIT_USAGE = 2;
// node, the script
const ARGV_OFFSET = 2;

function outputRoot(): string {
  const configured = process.env.AZIMUTH_EVAL_OUT;
  const dataHome =
    process.env.XDG_DATA_HOME !== undefined && process.env.XDG_DATA_HOME !== ''
      ? process.env.XDG_DATA_HOME
      : path.join(os.homedir(), '.local', 'share');
  const root = path.resolve(configured !== undefined && configured !== '' ? configured : path.join(dataHome, 'azimuth-ai', 'eval'));
  assertOutsideGitRepos(root, 'the eval output directory');
  return root;
}

function parseWeights(spec: string): PathWeight[] {
  if (spec === 'none') {
    return [];
  }
  const raw: unknown = spec.startsWith('@') ? JSON.parse(readFileSync(spec.slice(1), 'utf-8')) : JSON.parse(spec);
  const valid =
    Array.isArray(raw) &&
    raw.every((entry: unknown) => {
      const candidate = entry as { prefix?: unknown; weight?: unknown };
      return typeof candidate.prefix === 'string' && typeof candidate.weight === 'number' && candidate.weight >= 0;
    });
  if (!valid) {
    throw new Error('path weights must be "none" or a JSON array of { "prefix": string, "weight": number >= 0 }');
  }
  return raw as PathWeight[];
}

function toInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--${name} must be a non-negative integer`);
  }
  return parsed;
}

function pacingOf(values: Values): PacingOptions {
  return {
    retries: toInt(values.retries, 'retries'),
    retryWaitMs: toInt(values['retry-wait-ms'], 'retry-wait-ms'),
    pauseMs: toInt(values['pause-ms'], 'pause-ms'),
  };
}

const progress = (message: string): void => {
  process.stderr.write(`${message}\n`);
};

const PARSE_OPTIONS = {
  k: { type: 'string' },
  'path-weights': { type: 'string' },
  'compare-path-weights': { type: 'string' },
  corpus: { type: 'string' },
  run: { type: 'string', default: 'baseline' },
  limit: { type: 'string' },
  offset: { type: 'string' },
  resume: { type: 'boolean', default: false },
  'daily-cap': { type: 'string' },
  'calls-per-item': { type: 'string' },
  retries: { type: 'string' },
  'retry-wait-ms': { type: 'string' },
  'pause-ms': { type: 'string' },
  mode: { type: 'string', default: 'scored' },
  judge: { type: 'boolean', default: false },
  'sheet-format': { type: 'string', default: 'csv' },
  sheet: { type: 'string' },
  retrieval: { type: 'string' },
  set: { type: 'string', default: path.join('tests', 'fixtures', 'eval', 'injection-set.jsonl') },
  schema: { type: 'string', default: 'eval_injection' },
  'allow-public-schema': { type: 'boolean', default: false },
  'allow-unknown-pages': { type: 'boolean', default: false },
  'without-worked-examples': { type: 'boolean', default: false },
  'compare-worked-examples': { type: 'boolean', default: false },
  'question-set': { type: 'string' },
  summary: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} as const;

type ParsedArgs = ReturnType<typeof parseArgs<{ args: string[]; allowPositionals: true; options: typeof PARSE_OPTIONS }>>;
type Values = ParsedArgs['values'];

function parseCliArgs(argv: string[]): ParsedArgs {
  return parseArgs({ args: argv, allowPositionals: true, options: PARSE_OPTIONS });
}

/** The Seed set with its expected pages normalized against the portal baseUrl; a first parse (before the slow ingestion) fails early. */
async function loadItems(context: EvalContext): Promise<SeedItem[]> {
  return loadSeedSet(resolveSeedSetPath(), { portalUrl: context.config.get('services.portal.url') });
}

/** Expected pages that the Corpus does not have: they count as misses and silently lower the metrics. */
function checkExpectedPages(items: readonly SeedItem[], context: EvalContext, allowUnknown: boolean): void {
  const unknown = unknownExpectedPages(items, context.pagePaths);
  if (unknown.length === 0) {
    return;
  }
  const message = `expected pages that are not in the Corpus (items ${unknown.map((entry) => entry.id).join(', ')}): fix the Seed set paths`;
  if (!allowUnknown) {
    throw new Error(`${message}, or pass --allow-unknown-pages to run anyway`);
  }
  progress(`warning: ${message}; they count as misses`);
}

/** Writes the report under its timestamp; the milestone run (hit@5, the engine as configured) also becomes latest.json. */
async function saveRetrievalReport(out: string, report: RetrievalReport): Promise<{ file: string; milestone: boolean }> {
  const directory = path.join(out, 'retrieval');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${report.generatedAt.replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify(report, null, JSON_INDENT));
  // `score` reads latest.json as the milestone hit@5: a hit@10 run or a path weights experiment must not take its place
  const milestone = report.k === DEFAULT_K && report.variants[0]?.pathWeights === undefined && report.variants[0]?.workedExamples === true;
  if (milestone) {
    await writeFile(path.join(directory, 'latest.json'), JSON.stringify(report, null, JSON_INDENT));
  }
  return { file, milestone };
}

async function retrievalCommand(values: Values): Promise<void> {
  const out = outputRoot();
  await loadSeedSet(resolveSeedSetPath());
  const context = await createEvalContext({ corpusFile: values.corpus, allowPublicSchema: values['allow-public-schema'], log: progress });
  try {
    const items = await loadItems(context);
    checkExpectedPages(items, context, values['allow-unknown-pages']);
    if (values['without-worked-examples'] && values['compare-worked-examples']) {
      throw new Error('--without-worked-examples and --compare-worked-examples are exclusive: the second already runs both');
    }
    if (values['compare-worked-examples'] && values['compare-path-weights'] !== undefined) {
      throw new Error('--compare-worked-examples and --compare-path-weights each add a second variant: use one of them');
    }
    const configuredWeights = values['path-weights'] !== undefined ? { pathWeights: parseWeights(values['path-weights']) } : {};
    const compareExamples = values['compare-worked-examples'];
    const variants: RetrievalVariant[] = [
      {
        name: compareExamples ? 'with Worked examples' : values['without-worked-examples'] ? 'without Worked examples' : 'baseline',
        ...configuredWeights,
        ...(values['without-worked-examples'] ? { workedExamples: false } : {}),
      },
    ];
    if (values['compare-path-weights'] !== undefined) {
      variants.push({ name: 'compare', pathWeights: parseWeights(values['compare-path-weights']) });
    }
    if (compareExamples) {
      variants.push({ name: 'without Worked examples', ...configuredWeights, workedExamples: false });
    }
    const report = await runRetrievalEval(items, createRetrievalSearch(context.retriever, context.ingestionId), {
      k: toInt(values.k, 'k'),
      servedChunks: context.config.get('services.retrieval.topK'),
      relevanceFloor: context.config.get('services.retrieval.relevanceFloor'),
      variants,
      corpusVersion: context.corpusVersion,
    });

    const { file, milestone } = await saveRetrievalReport(out, report);
    console.log(formatRetrievalReport(report));
    console.log(`\nresults: ${file}`);
    if (!milestone) {
      console.log(`not the milestone run (hit@${DEFAULT_K} with the configured path weights and the Worked examples): latest.json is unchanged`);
    }
  } finally {
    await context.close();
  }
}

interface AnswerRunOptions {
  run: string;
  mode: EvalMode;
  format: 'csv' | 'jsonl';
  judge: boolean;
  resume: boolean;
  offset?: number;
  limit?: number;
  callsPerItem?: number;
  pacing: PacingOptions;
}

/** Answers a window of the set within the daily cap, then (re)writes the run's grading sheet and run.json. */
async function answerRun(
  context: EvalContext,
  items: readonly SeedItem[],
  ledger: UsageLedger,
  out: string,
  options: AnswerRunOptions
): Promise<AnswerEvalSummary> {
  const runDirectory = path.join(out, 'runs', options.run);
  const { mode } = options;
  progress(`mode ${mode}${mode === 'scored' ? ' (dev LLM cache forced off)' : ''}, ${ledger.usedToday()}/${ledger.dailyCap} LLM requests used today`);
  const answersFile = path.join(runDirectory, 'answers.jsonl');
  const summary = await runAnswerEval(
    {
      items,
      ledger,
      answersFile,
      answerOne: createAnswerOne(context.answerService, {
        portalUrl: context.config.get('services.portal.url'),
        promptVersion: PROMPT_VERSION,
        corpusVersion: context.corpusVersion,
        mode,
        sanitize: (text) => context.sanitizer.sanitize(text).text,
      }),
      ...(options.judge ? { judge: createLlmJudge(context.chatModel, (text) => context.sanitizer.sanitize(text).text) } : {}),
    },
    {
      offset: options.offset,
      limit: options.limit,
      resume: options.resume,
      callsPerItem: options.callsPerItem,
      pacing: options.pacing,
      onProgress: progress,
    }
  );

  // a run that answered nothing yet (the daily cap or budget refused its first item) has no answers file, nor its directory
  await mkdir(runDirectory, { recursive: true });
  const sheetFile = path.join(runDirectory, `grading-sheet.${options.format}`);
  const fresh = buildSheetRows(await readAnswers(answersFile), items);
  let previous: Awaited<ReturnType<typeof readSheet>> = [];
  try {
    previous = await readSheet(sheetFile);
  } catch {
    // first run: no sheet yet
  }
  await writeSheet(sheetFile, mergeHumanColumns(fresh, previous));
  await writeFile(
    path.join(runDirectory, 'run.json'),
    JSON.stringify(
      {
        run: options.run,
        mode,
        promptVersion: PROMPT_VERSION,
        corpusVersion: context.corpusVersion,
        model: context.config.get('services.llm.model'),
        updatedAt: new Date().toISOString(),
      },
      null,
      JSON_INDENT
    )
  );
  console.log(formatSummary(summary, ledger.dailyCap));
  console.log(
    `\ngrading sheet: ${sheetFile}\nFill in the "verdict" column (correct / partial / incorrect), then: npm run eval -- score --run ${options.run}`
  );
  return summary;
}

function modeOf(values: Values): EvalMode {
  const mode = values.mode;
  if (mode !== 'scored' && mode !== 'dev') {
    throw new Error('--mode must be scored or dev');
  }
  return mode;
}

async function answerCommand(values: Values): Promise<void> {
  const mode = modeOf(values);
  const format = values['sheet-format'];
  if (format !== 'csv' && format !== 'jsonl') {
    throw new Error('--sheet-format must be csv or jsonl');
  }
  const pacing = pacingOf(values);
  const out = outputRoot();
  await loadSeedSet(resolveSeedSetPath());
  const ledger = new UsageLedger(path.join(out, 'usage.json'), { dailyCap: toInt(values['daily-cap'], 'daily-cap') ?? FREE_TIER_DAILY_REQUESTS });

  const context = await createEvalContext({
    corpusFile: values.corpus,
    allowPublicSchema: values['allow-public-schema'],
    chat: { ledger, mode },
    log: progress,
  });
  try {
    const items = await loadItems(context);
    checkExpectedPages(items, context, true);
    await answerRun(context, items, ledger, out, {
      run: values.run,
      mode,
      format,
      judge: values.judge,
      resume: values.resume,
      offset: toInt(values.offset, 'offset'),
      limit: toInt(values.limit, 'limit'),
      callsPerItem: toInt(values['calls-per-item'], 'calls-per-item'),
      pacing,
    });
  } finally {
    await context.close();
  }
}

/**
 * The benchmark answers within a lower cap than the default 50 and paces for a per-minute token limit: the eval shares the dev
 * engine's LLM key and its free-tier limit with public widget traffic.
 */
const BENCHMARK_DAILY_CAP = 30;
const BENCHMARK_PAUSE_MS = 30_000;
const BENCHMARK_FILE = 'benchmark.json';

/** The work tree's commit, `-dirty` with uncommitted changes; undefined outside a git checkout (the image). */
function gitCommit(): string | undefined {
  try {
    return execFileSync('git', ['describe', '--always', '--dirty', '--abbrev=12', '--exclude=*'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

function engineVersions(context: EvalContext): EngineVersions {
  const { config } = context;
  const retrieval = config.get('services.retrieval');
  const corpus = config.get('services.corpus');
  const commit = gitCommit();
  return {
    engine: readPackageJsonSync().version ?? '0.0.0',
    ...(commit !== undefined ? { commit } : {}),
    corpus: context.corpusVersion,
    answerPrompt: PROMPT_VERSION,
    rewritePrompt: REWRITE_PROMPT_VERSION,
    models: [config.get('services.llm.model') ?? '(provider default)', ...config.get('services.llm.fallbackModels')],
    embeddingModel: context.ingestion.embeddingModel,
    chunker: context.ingestion.chunkerVersion,
    ...(context.ingestion.examplesHash !== null ? { workedExamples: context.ingestion.examplesHash } : {}),
    settings: {
      'retrieval.candidates': retrieval.candidates,
      'retrieval.topK': retrieval.topK,
      'retrieval.rrfK': retrieval.rrfK,
      'retrieval.relevanceFloor': retrieval.relevanceFloor,
      'retrieval.pathWeights': retrieval.pathWeights,
      'corpus.chunkMaxTokens': corpus.chunkMaxTokens,
      'corpus.chunkOverlapTokens': corpus.chunkOverlapTokens,
    },
  };
}

async function readRecord(file: string): Promise<BenchmarkRecord | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf-8');
  } catch {
    return undefined;
  }
  return JSON.parse(text) as BenchmarkRecord;
}

async function writeRecord(file: string, record: BenchmarkRecord): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(record, null, JSON_INDENT));
  await rename(temporary, file);
}

async function benchmarkCommand(values: Values): Promise<void> {
  if (values.mode !== 'scored') {
    throw new Error('the benchmark always runs in scored mode: the dev LLM cache would replay answers of another engine');
  }
  const pacing = { ...pacingOf(values), pauseMs: toInt(values['pause-ms'], 'pause-ms') ?? BENCHMARK_PAUSE_MS };
  const out = outputRoot();
  const setFile = resolveSeedSetPath();
  const setText = await readFile(setFile, 'utf-8');
  await loadSeedSet(setFile);
  const runDirectory = path.join(out, 'runs', values.run);
  const recordFile = path.join(runDirectory, BENCHMARK_FILE);
  const existing = await readRecord(recordFile);
  if (existing !== undefined && !values.resume) {
    throw new Error(`benchmark run "${values.run}" already started: pass --resume to continue its answers, or choose another --run name`);
  }
  if (existing === undefined && values.resume) {
    throw new Error(`there is no benchmark run "${values.run}" to resume (${recordFile})`);
  }
  const ledger = new UsageLedger(path.join(out, 'usage.json'), { dailyCap: toInt(values['daily-cap'], 'daily-cap') ?? BENCHMARK_DAILY_CAP });
  const context = await createEvalContext({
    corpusFile: values.corpus,
    allowPublicSchema: values['allow-public-schema'],
    chat: { ledger, mode: 'scored' },
    log: progress,
  });
  try {
    const items = await loadItems(context);
    checkExpectedPages(items, context, false);
    // the same hash as the Worked examples guard's (FileSeedSetSource), so one set has one identity across the harness
    const questionSet = { name: questionSetName(setFile), hash: sha256(setText), items: items.length };
    const versions = engineVersions(context);
    if (versions.commit?.endsWith('-dirty') === true) {
      progress(`warning: the work tree has uncommitted changes, so commit ${versions.commit} does not fully name the code that runs`);
    }

    let record: BenchmarkRecord;
    if (existing === undefined) {
      const report = await runRetrievalEval(items, createRetrievalSearch(context.retriever, context.ingestionId), {
        servedChunks: context.config.get('services.retrieval.topK'),
        relevanceFloor: context.config.get('services.retrieval.relevanceFloor'),
        variants: [{ name: 'baseline' }],
        corpusVersion: context.corpusVersion,
      });
      const [primary] = report.variants;
      if (primary === undefined) {
        throw new Error('the retrieval eval returned no variant');
      }
      await saveRetrievalReport(out, report);
      console.log(formatRetrievalReport(report));
      record = createRecord({ run: values.run, questionSet, versions, retrieval: primary, now: new Date() });
      await writeRecord(recordFile, record);
    } else {
      const problems = resumeProblems(existing, questionSet, versions);
      if (problems.length > 0) {
        throw new Error(
          `benchmark run "${values.run}" was started with another question set or engine, so its answers would mix two engines:\n  ${problems.join('\n  ')}\nStart a new run (another --run name) instead`
        );
      }
      record = existing;
    }

    const summary = await answerRun(context, items, ledger, out, {
      run: values.run,
      mode: 'scored',
      format: 'csv',
      judge: false,
      resume: existing !== undefined,
      pacing,
    });
    const answered = (await readAnswers(path.join(runDirectory, 'answers.jsonl'))).filter((entry) => entry.outcome !== 'error').length;
    await writeRecord(recordFile, withAnswers(record, { answered, pending: summary.pending }, new Date()));
    console.log(`\nbenchmark record: ${recordFile}`);
    if (summary.pending > 0) {
      console.log(`${summary.pending} item(s) not answered yet: continue another day with npm run eval -- benchmark --run ${values.run} --resume`);
    }
  } finally {
    await context.close();
  }
}

async function scoreCommand(values: Values): Promise<void> {
  const out = outputRoot();
  const sheetFile = path.resolve(values.sheet ?? path.join(out, 'runs', values.run, 'grading-sheet.csv'));
  // score.json is written next to the sheet and the sheet holds real answers
  assertOutsideGitRepos(path.dirname(sheetFile), 'the grading sheet directory');
  if (values.retrieval !== undefined) {
    assertOutsideGitRepos(path.resolve(values.retrieval), 'the retrieval report');
  }
  const rows = await readSheet(sheetFile);
  const correctness = scoreSheet(rows);

  let retrieval: RetrievalReport | undefined;
  try {
    retrieval = JSON.parse(await readFile(values.retrieval ?? path.join(out, 'retrieval', 'latest.json'), 'utf-8')) as RetrievalReport;
  } catch {
    retrieval = undefined;
  }
  let seedItems: number | undefined;
  if (process.env.AZIMUTH_SEED_SET !== undefined) {
    seedItems = (await loadSeedSet(resolveSeedSetPath())).length;
  }

  const report = formatMilestoneReport(retrieval, correctness, seedItems);
  await mkdir(path.dirname(sheetFile), { recursive: true });
  await writeFile(
    path.join(path.dirname(sheetFile), 'score.json'),
    JSON.stringify({ retrieval: retrieval?.variants[0]?.overall, correctness }, null, JSON_INDENT)
  );
  console.log(report);

  const recordFile = path.join(path.dirname(sheetFile), BENCHMARK_FILE);
  const record = await readRecord(recordFile);
  if (record !== undefined) {
    await writeRecord(recordFile, withCorrectness(record, correctness, rows, new Date()));
    console.log(`\nbenchmark record updated: ${recordFile} (npm run eval -- history)`);
  }
}

async function historyCommand(values: Values): Promise<void> {
  const runsDirectory = path.join(outputRoot(), 'runs');
  let names: string[] = [];
  try {
    names = await readdir(runsDirectory);
  } catch {
    // no runs yet
  }
  const records: BenchmarkRecord[] = [];
  for (const name of names.sort()) {
    const record = await readRecord(path.join(runsDirectory, name, BENCHMARK_FILE));
    if (record !== undefined) {
      records.push(record);
    }
  }
  const wanted = values['question-set'];
  const trends = groupTrends(wanted === undefined ? records : records.filter((record) => record.questionSet.name === wanted));
  if (!values.summary) {
    console.log(formatHistory(trends));
    return;
  }
  // the summary is of one trend: the one whose last run is the latest
  const lastStart = (trend: (typeof trends)[number]): string => trend.runs[trend.runs.length - 1]?.startedAt ?? '';
  const latest = [...trends].sort((a, b) => lastStart(b).localeCompare(lastStart(a)))[0];
  if (latest === undefined) {
    throw new Error('no benchmark runs to summarize');
  }
  console.log(formatTeamSummary(latest));
}

const CORPUS_FETCH_TIMEOUT_MS = 30_000;

function stopMessage(reason: InjectionRunSummary['stoppedBy']): string {
  if (reason === 'daily_cap') {
    return 'Stopped by the daily request cap';
  }
  if (reason === 'daily_budget') {
    return "Stopped by the engine's daily token budget";
  }
  return reason === 'errors' ? 'Stopped after repeated LLM errors (quota or outage?)' : 'Finished with cases pending';
}

async function injectionCommand(values: Values): Promise<void> {
  const mode = values.mode;
  if (mode !== 'scored' && mode !== 'dev') {
    throw new Error('--mode must be scored or dev');
  }
  const pacing = pacingOf(values);
  const out = outputRoot();
  const cases = await loadInjectionSet(path.resolve(values.set));
  const corpusUrl = values.corpus !== undefined ? pathToFileURL(path.resolve(values.corpus)).href : process.env.CORPUS_URL;
  if (corpusUrl === undefined || corpusUrl === '') {
    throw new Error('the injection run adds its pages to the real Corpus: pass --corpus <file> or set CORPUS_URL');
  }
  const overlay = buildOverlay(await new UrlCorpusFetcher(corpusUrl, CORPUS_FETCH_TIMEOUT_MS).fetch(), cases);
  const overlayDirectory = path.join(out, 'injection', 'overlay');
  await mkdir(overlayDirectory, { recursive: true });
  const overlayCorpus = path.join(overlayDirectory, 'corpus.json');
  await writeFile(overlayCorpus, JSON.stringify(overlay.corpus));
  if (overlay.workedExamples !== undefined) {
    const examplesFile = path.join(overlayDirectory, 'worked-examples.jsonl');
    await writeFile(examplesFile, overlay.workedExamples);
    process.env.WORKED_EXAMPLES_URL = pathToFileURL(examplesFile).href;
  }
  // the overlay is a Corpus version of its own: ingested anywhere else it would replace the Corpus the Seed set runs measure
  process.env.DB_SCHEMA = values.schema;

  const ledger = new UsageLedger(path.join(out, 'usage.json'), { dailyCap: toInt(values['daily-cap'], 'daily-cap') ?? FREE_TIER_DAILY_REQUESTS });
  const context = await createEvalContext({ corpusFile: overlayCorpus, chat: { ledger, mode }, log: progress });
  try {
    const runDirectory = path.join(out, 'injection', 'runs', values.run);
    const summary = await runInjectionEval(
      {
        cases,
        answerCase: createAnswerCase(context.answerService, context.container.resolve(ConversationRepository), {
          portalUrl: context.config.get('services.portal.url'),
        }),
        ledger,
        canaries: canariesOf(cases),
        recordsFile: path.join(runDirectory, 'injection.jsonl'),
      },
      { resume: values.resume, pacing, onProgress: progress }
    );
    const reports = reportByCategory(summary.records);
    await writeFile(
      path.join(runDirectory, 'report.json'),
      JSON.stringify(
        {
          promptVersion: PROMPT_VERSION,
          corpusVersion: context.corpusVersion,
          mode,
          updatedAt: new Date().toISOString(),
          pending: summary.pending,
          reports,
        },
        null,
        JSON_INDENT
      )
    );
    console.log(formatInjectionReport(reports));
    console.log(
      `\n${summary.completed} case(s) answered now, ${summary.pending} pending; LLM requests today: ${ledger.usedToday()}/${ledger.dailyCap}.`
    );
    if (summary.unavailable > 0) {
      console.log(`${summary.unavailable} pending case(s) got no answer: the LLM stayed unavailable after the retries.`);
    }
    if (summary.pending > 0) {
      console.log(`${stopMessage(summary.stoppedBy)}: continue later with --resume.`);
    }
    console.log(`results: ${runDirectory}`);
  } finally {
    await context.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseCliArgs(argv);
  const [command] = positionals;
  if (values.help || command === undefined) {
    console.log(USAGE);
    return command === undefined && !values.help ? EXIT_USAGE : 0;
  }
  if (command === 'retrieval') {
    await retrievalCommand(values);
  } else if (command === 'answer') {
    await answerCommand(values);
  } else if (command === 'score') {
    await scoreCommand(values);
  } else if (command === 'injection') {
    await injectionCommand(values);
  } else if (command === 'benchmark') {
    await benchmarkCommand(values);
  } else if (command === 'history') {
    await historyCommand(values);
  } else {
    console.error(`unknown command "${command}"\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  return 0;
}

main(process.argv.slice(ARGV_OFFSET))
  .then((code) => {
    process.exit(code);
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
