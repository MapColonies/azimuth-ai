import type { PathWeight } from '@src/retrieval/fusion';
import { PASS_MARKS, PERCENT, SHORT_VERSION_LENGTH, percent, rateOf, verdictFor, type MarkVerdict } from './passMarks';
import { searchTextOf, type SeedItem } from './seedSet';

/** How many chunks the search returns for ranking: deep enough to find the first 5 distinct pages. */
const RANK_DEPTH = 50;
const DEFAULT_K = 5;
const NOT_FOUND = -1;
const LABEL_WIDTH = 22;
const COUNT_WIDTH = 3;

interface SearchResult {
  /** The ranked chunks, best first. */
  chunks: { path: string }[];
  /** The best cosine similarity of the query, which the answer path compares with the relevance floor. */
  bestSimilarity?: number;
}

/** What a variant changes about the search, besides the query. */
interface SearchVariant {
  /** `undefined` keeps the configured weights; an empty array turns weighting off. */
  pathWeights?: readonly PathWeight[];
  /** `false` searches without the Worked example chunks; `undefined` and `true` search them like any other chunk. */
  workedExamples?: boolean;
}

/** A search over the ingested Corpus: the ranked chunk paths for a query, with an optional path weights override and Worked examples switch. */
type RetrievalSearch = (query: string, pathWeights: readonly PathWeight[] | undefined, variant?: SearchVariant) => Promise<SearchResult>;

interface RetrievalVariant {
  name: string;
  /** `undefined` keeps the configured weights; an empty array turns weighting off. */
  pathWeights?: PathWeight[];
  /** `false` leaves the Worked examples out of the search (the Seed set must not score lower with them than without). */
  workedExamples?: boolean;
}

interface ItemRetrieval {
  id: string;
  kind: string;
  language: string;
  /** Which text was searched. */
  via: 'question' | 'searchQueryEn';
  hit: boolean;
  /** 1-based rank, among the distinct pages, of the first expected page; undefined when it is not in the ranking. */
  rank?: number;
  /** Whether an expected page is among the chunks the LLM would be shown (the first `servedChunks` chunks). */
  servedHit: boolean;
  /** The first `k` distinct pages. */
  topPages: string[];
  /** Whether the query's best similarity is under the relevance floor: the answer path would say not_covered without an LLM call. */
  belowFloor: boolean;
}

interface HitStats {
  items: number;
  hits: number;
  rate?: number;
}

/**
 * Items the portal does not answer (`expected: not_covered`): they have no page to hit. Under the relevance floor the answer path says
 * not_covered without an LLM call; over it, the LLM decides.
 */
interface NotCoveredStats {
  items: number;
  belowFloor: number;
  /** `belowFloor / items`; undefined without a relevance floor or items. */
  rate?: number;
  results: { id: string; belowFloor: boolean }[];
}

interface VariantReport {
  name: string;
  pathWeights?: PathWeight[];
  /** Whether the search included the Worked example chunks. */
  workedExamples: boolean;
  k: number;
  overall: HitStats;
  servedHitRate?: number;
  /** Items searched with the question itself vs with their English form (non-English and follow-up items), reported separately. */
  byQuery: Record<'question' | 'searchQueryEn', HitStats>;
  byKind: Record<string, HitStats>;
  verdict: MarkVerdict;
  /** Items the answer path would refuse as not covered (similarity under `services.retrieval.relevanceFloor`), hit or not. */
  belowFloor: { items: string[]; hits: number };
  notCovered: NotCoveredStats;
  /** Items that cannot be measured: non-English without an English form. */
  skipped: { id: string; reason: string }[];
  results: ItemRetrieval[];
}

interface RetrievalReport {
  generatedAt: string;
  corpusVersion?: string;
  k: number;
  passMark: number;
  items: number;
  variants: VariantReport[];
}

function distinctPages(chunks: readonly { path: string }[]): string[] {
  return [...new Set(chunks.map((chunk) => chunk.path))];
}

function stats(results: readonly ItemRetrieval[]): HitStats {
  const hits = results.filter((result) => result.hit).length;
  return { items: results.length, hits, rate: rateOf(hits, results.length) };
}

async function evaluateVariant(
  items: readonly SeedItem[],
  search: RetrievalSearch,
  variant: RetrievalVariant,
  k: number,
  servedChunks: number,
  relevanceFloor: number | undefined
): Promise<VariantReport> {
  const results: ItemRetrieval[] = [];
  const notCovered: NotCoveredStats['results'] = [];
  const skipped: VariantReport['skipped'] = [];

  for (const item of items) {
    const text = searchTextOf(item);
    if (text === undefined) {
      skipped.push({ id: item.id, reason: 'not English and no searchQueryEn' });
      continue;
    }
    const { chunks, bestSimilarity } = await search(text.query, variant.pathWeights, { workedExamples: variant.workedExamples });
    const belowFloor = relevanceFloor !== undefined && bestSimilarity !== undefined && bestSimilarity < relevanceFloor;
    if (item.expected === 'not_covered') {
      notCovered.push({ id: item.id, belowFloor });
      continue;
    }
    const pages = distinctPages(chunks);
    const expected = new Set(item.expectedPages);
    const index = pages.findIndex((page) => expected.has(page));
    results.push({
      id: item.id,
      kind: item.kind,
      language: item.language,
      via: text.via,
      hit: index !== NOT_FOUND && index < k,
      ...(index !== NOT_FOUND ? { rank: index + 1 } : {}),
      servedHit: chunks.slice(0, servedChunks).some((chunk) => expected.has(chunk.path)),
      topPages: pages.slice(0, k),
      belowFloor,
    });
  }

  const overall = stats(results);
  const kinds = [...new Set(results.map((result) => result.kind))].sort();
  return {
    name: variant.name,
    ...(variant.pathWeights !== undefined ? { pathWeights: variant.pathWeights } : {}),
    workedExamples: variant.workedExamples !== false,
    k,
    overall,
    servedHitRate: rateOf(results.filter((result) => result.servedHit).length, results.length),
    byQuery: {
      question: stats(results.filter((result) => result.via === 'question')),
      searchQueryEn: stats(results.filter((result) => result.via === 'searchQueryEn')),
    },
    byKind: Object.fromEntries(kinds.map((kind) => [kind, stats(results.filter((result) => result.kind === kind))])),
    // the pass mark is for hit@5: a hit@10 (or any other k) is reported without a PASS/FAIL
    verdict: k === DEFAULT_K ? verdictFor(overall.rate, PASS_MARKS.hitAt5) : 'NO_DATA',
    belowFloor: {
      items: results.filter((result) => result.belowFloor).map((result) => result.id),
      hits: results.filter((result) => result.belowFloor && result.hit).length,
    },
    notCovered: {
      items: notCovered.length,
      belowFloor: notCovered.filter((result) => result.belowFloor).length,
      rate: relevanceFloor === undefined ? undefined : rateOf(notCovered.filter((result) => result.belowFloor).length, notCovered.length),
      results: notCovered,
    },
    skipped,
    results,
  };
}

interface RetrievalEvalOptions {
  /** The k of hit@k, 5 for the pass mark. */
  k?: number;
  /** How many chunks the LLM is shown (`services.retrieval.topK`). */
  servedChunks: number;
  /** `services.retrieval.relevanceFloor`: items under it are reported, because the answer path refuses them without an LLM call. */
  relevanceFloor?: number;
  /** At least one; the first is the primary result. */
  variants: RetrievalVariant[];
  corpusVersion?: string;
  now?: () => Date;
}

/**
 * Retrieval hit@k over the Seed set, with no LLM call: an item is a hit when one of its expected pages is among the first k distinct
 * pages of the ranking. Items with an English search form are searched with it and reported separately from the others.
 */
async function runRetrievalEval(items: readonly SeedItem[], search: RetrievalSearch, options: RetrievalEvalOptions): Promise<RetrievalReport> {
  const k = options.k ?? DEFAULT_K;
  const variants: VariantReport[] = [];
  for (const variant of options.variants) {
    variants.push(await evaluateVariant(items, search, variant, k, options.servedChunks, options.relevanceFloor));
  }
  return {
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    ...(options.corpusVersion !== undefined ? { corpusVersion: options.corpusVersion } : {}),
    k,
    passMark: PASS_MARKS.hitAt5,
    items: items.length,
    variants,
  };
}

function describeStats(label: string, value: HitStats): string {
  return `  ${label.padEnd(LABEL_WIDTH)} ${String(value.hits).padStart(COUNT_WIDTH)}/${String(value.items).padEnd(COUNT_WIDTH)} ${percent(value.rate)}`;
}

function describeWeights(variant: VariantReport): string {
  const examples = variant.workedExamples ? 'with Worked examples' : 'without Worked examples';
  if (variant.pathWeights === undefined) {
    return `configured path weights, ${examples}`;
  }
  const weights =
    variant.pathWeights.length === 0 ? 'no path weights' : variant.pathWeights.map((entry) => `${entry.prefix} x${entry.weight}`).join(', ');
  return `${weights}, ${examples}`;
}

/** The report as text: hit@k per variant against the pass mark, with the item groups reported separately. */
function formatRetrievalReport(report: RetrievalReport): string {
  const markNote = report.k === DEFAULT_K ? `pass mark ${percent(report.passMark)}` : `no pass mark: it is for hit@${DEFAULT_K}`;
  const lines: string[] = [`Retrieval hit@${report.k} (${markNote}), ${report.items} Seed set items, no LLM calls`];
  if (report.corpusVersion !== undefined) {
    lines.push(`Corpus version ${report.corpusVersion.slice(0, SHORT_VERSION_LENGTH)}`);
  }
  for (const variant of report.variants) {
    lines.push('', `Variant "${variant.name}" (${describeWeights(variant)})`);
    lines.push(describeStats(`hit@${report.k} overall`, variant.overall) + (report.k === DEFAULT_K ? `  ${variant.verdict}` : ''));
    lines.push(describeStats('  question searched', variant.byQuery.question));
    lines.push(describeStats('  searchQueryEn searched', variant.byQuery.searchQueryEn));
    for (const [kind, value] of Object.entries(variant.byKind)) {
      lines.push(describeStats(`  kind ${kind}`, value));
    }
    lines.push(`  in the chunks the LLM sees: ${percent(variant.servedHitRate)}`);
    if (variant.belowFloor.items.length > 0) {
      lines.push(
        `  under the relevance floor (${variant.belowFloor.items.length}, ${variant.belowFloor.hits} of them hits): the answer path says not_covered without an LLM call: ${variant.belowFloor.items.join(', ')}`
      );
    }
    if (variant.notCovered.items > 0) {
      lines.push(
        `  not_covered items under the relevance floor (refused without an LLM call): ${String(variant.notCovered.belowFloor).padStart(COUNT_WIDTH)}/${String(variant.notCovered.items).padEnd(COUNT_WIDTH)} ${percent(variant.notCovered.rate)}`
      );
      const over = variant.notCovered.results.filter((result) => !result.belowFloor).map((result) => result.id);
      if (over.length > 0) {
        lines.push(`  not_covered items over the floor (the LLM decides): ${over.join(', ')}`);
      }
    }
    if (variant.skipped.length > 0) {
      lines.push(`  not measurable (${variant.skipped.length}): ${variant.skipped.map((entry) => entry.id).join(', ')}`);
    }
    const misses = variant.results.filter((result) => !result.hit);
    if (misses.length > 0) {
      lines.push(`  misses: ${misses.map((miss) => `${miss.id}${miss.rank !== undefined ? ` (rank ${miss.rank})` : ''}`).join(', ')}`);
    }
  }
  const [primary, second] = report.variants;
  if (primary !== undefined && second !== undefined && primary.overall.rate !== undefined && second.overall.rate !== undefined) {
    const delta = (second.overall.rate - primary.overall.rate) * PERCENT;
    lines.push('', `"${second.name}" vs "${primary.name}": ${delta >= 0 ? '+' : ''}${delta.toFixed(1)} percentage points hit@${report.k}`);
    if (primary.workedExamples !== second.workedExamples) {
      // the first variant is the one the engine runs as configured; the question is whether the Worked examples lower the Seed set scores
      const withExamples = primary.workedExamples ? primary : second;
      const without = primary.workedExamples ? second : primary;
      const change = ((withExamples.overall.rate ?? 0) - (without.overall.rate ?? 0)) * PERCENT;
      lines.push(
        change < 0
          ? `Worked examples LOWER hit@${report.k} by ${(-change).toFixed(1)} percentage points: review them before using them`
          : `Worked examples do not lower hit@${report.k} (${change >= 0 ? '+' : ''}${change.toFixed(1)} percentage points)`
      );
    }
  }
  return lines.join('\n');
}

export { runRetrievalEval, formatRetrievalReport, RANK_DEPTH, DEFAULT_K };
export type {
  SearchResult,
  SearchVariant,
  RetrievalSearch,
  RetrievalVariant,
  RetrievalReport,
  VariantReport,
  ItemRetrieval,
  HitStats,
  NotCoveredStats,
  RetrievalEvalOptions,
};
