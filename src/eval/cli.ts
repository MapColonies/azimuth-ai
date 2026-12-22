// this import must be called before the first import of tsyringe
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PROMPT_VERSION } from '@src/answering/prompt';
import { ConversationRepository } from '@src/conversations/conversationRepository';
import { UrlCorpusFetcher } from '@src/corpus/corpusFetcher';
import type { PathWeight } from '@src/retrieval/fusion';
import { assertOutsideGitRepos } from '@common/pathGuard';
import { createAnswerOne, createRetrievalSearch } from './adapters';
import { buildSheetRows, formatSummary, readAnswers, runAnswerEval } from './answerEval';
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

    const directory = path.join(out, 'retrieval');
    await mkdir(directory, { recursive: true });
    const stamp = report.generatedAt.replace(/[:.]/g, '-');
    await writeFile(path.join(directory, `${stamp}.json`), JSON.stringify(report, null, JSON_INDENT));
    // `score` reads latest.json as the milestone hit@5: a hit@10 run or a path weights experiment must not take its place
    const milestone = report.k === DEFAULT_K && report.variants[0]?.pathWeights === undefined && report.variants[0]?.workedExamples === true;
    if (milestone) {
      await writeFile(path.join(directory, 'latest.json'), JSON.stringify(report, null, JSON_INDENT));
    }
    console.log(formatRetrievalReport(report));
    console.log(`\nresults: ${path.join(directory, `${stamp}.json`)}`);
    if (!milestone) {
      console.log(`not the milestone run (hit@${DEFAULT_K} with the configured path weights and the Worked examples): latest.json is unchanged`);
    }
  } finally {
    await context.close();
  }
}

async function answerCommand(values: Values): Promise<void> {
  const mode = values.mode;
  if (mode !== 'scored' && mode !== 'dev') {
    throw new Error('--mode must be scored or dev');
  }
  const format = values['sheet-format'];
  if (format !== 'csv' && format !== 'jsonl') {
    throw new Error('--sheet-format must be csv or jsonl');
  }
  const pacing = pacingOf(values);
  const out = outputRoot();
  await loadSeedSet(resolveSeedSetPath());
  const runDirectory = path.join(out, 'runs', values.run);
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
    progress(
      `mode ${mode}${mode === 'scored' ? ' (dev LLM cache forced off)' : ''}, ${ledger.usedToday()}/${ledger.dailyCap} LLM requests used today`
    );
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
        ...(values.judge ? { judge: createLlmJudge(context.chatModel, (text) => context.sanitizer.sanitize(text).text) } : {}),
      },
      {
        offset: toInt(values.offset, 'offset'),
        limit: toInt(values.limit, 'limit'),
        resume: values.resume,
        callsPerItem: toInt(values['calls-per-item'], 'calls-per-item'),
        pacing,
        onProgress: progress,
      }
    );

    // a run that answered nothing yet (the daily cap or budget refused its first item) has no answers file, nor its directory
    await mkdir(runDirectory, { recursive: true });
    const sheetFile = path.join(runDirectory, `grading-sheet.${format}`);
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
          run: values.run,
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
      `\ngrading sheet: ${sheetFile}\nFill in the "verdict" column (correct / partial / incorrect), then: npm run eval -- score --run ${values.run}`
    );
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
  const correctness = scoreSheet(await readSheet(sheetFile));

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
