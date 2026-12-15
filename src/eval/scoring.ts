import { DEFAULT_K, type RetrievalReport } from './retrievalEval';
import { normalizeVerdict, type SheetRow } from './gradingSheet';
import { PASS_MARKS, percent, rateOf, verdictFor, type MarkVerdict } from './passMarks';

interface GradeCounts {
  total: number;
  correct: number;
  partial: number;
  incorrect: number;
  /** Rows with an empty verdict. */
  ungraded: number;
  /** Rows with a verdict that is not correct, partial or incorrect (typos): they are not counted as graded. */
  unrecognized: string[];
}

/** Rows the portal does not answer, scored from their outcome: a refusal (`not_covered`) is the right reply. Errored rows are left out. */
interface NotCoveredScore {
  items: number;
  refused: number;
  rate?: number;
  results: { id: string; refused: boolean }[];
}

interface CorrectnessScore extends GradeCounts {
  graded: number;
  /** correct / graded: partial answers are not correct. This is the number compared with the pass mark. */
  correctRate?: number;
  /** (correct + partial) / graded, for information. */
  lenientRate?: number;
  /** Whether every row is graded; the verdict is only final then. */
  complete: boolean;
  verdict: MarkVerdict;
  byKind: Record<string, { graded: number; correct: number; correctRate?: number }>;
  /** How often the optional LLM judge agreed with the human, among rows both graded. */
  judgeAgreement?: { compared: number; agreed: number; rate?: number };
  notCovered: NotCoveredScore;
  /** Answerable rows the engine refused as not covered. */
  wronglyRefused: string[];
}

function isNotCovered(row: SheetRow): boolean {
  return row.expected.trim() === 'not_covered';
}

function notCoveredScore(rows: readonly SheetRow[]): NotCoveredScore {
  const results = rows
    .filter((row) => isNotCovered(row) && row.outcome !== 'error')
    .map((row) => ({ id: row.id, refused: row.outcome === 'not_covered' }));
  const refused = results.filter((result) => result.refused).length;
  return { items: results.length, refused, rate: rateOf(refused, results.length), results };
}

/** Correctness from the filled-in sheet, against the pass mark. Only answerable rows take a human verdict; not_covered rows are scored apart. */
function scoreSheet(allRows: readonly SheetRow[]): CorrectnessScore {
  const rows = allRows.filter((row) => !isNotCovered(row));
  const counts: GradeCounts = { total: rows.length, correct: 0, partial: 0, incorrect: 0, ungraded: 0, unrecognized: [] };
  const kinds = new Map<string, { graded: number; correct: number }>();
  let compared = 0;
  let agreed = 0;

  for (const row of rows) {
    const verdict = normalizeVerdict(row.verdict);
    if (verdict === undefined) {
      if (row.verdict.trim() === '') {
        counts.ungraded++;
      } else {
        counts.unrecognized.push(row.id);
      }
      continue;
    }
    counts[verdict]++;
    const kind = kinds.get(row.kind) ?? { graded: 0, correct: 0 };
    kind.graded++;
    kind.correct += verdict === 'correct' ? 1 : 0;
    kinds.set(row.kind, kind);

    const judged = normalizeVerdict(row.judgeVerdict);
    if (judged !== undefined) {
      compared++;
      agreed += judged === verdict ? 1 : 0;
    }
  }

  const graded = counts.correct + counts.partial + counts.incorrect;
  const correctRate = rateOf(counts.correct, graded);
  return {
    ...counts,
    graded,
    correctRate,
    lenientRate: rateOf(counts.correct + counts.partial, graded),
    complete: graded === counts.total && counts.total > 0,
    verdict: verdictFor(correctRate, PASS_MARKS.correct),
    byKind: Object.fromEntries(
      [...kinds.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([kind, value]) => [kind, { ...value, correctRate: rateOf(value.correct, value.graded) }])
    ),
    ...(compared > 0 ? { judgeAgreement: { compared, agreed, rate: rateOf(agreed, compared) } } : {}),
    notCovered: notCoveredScore(allRows),
    wronglyRefused: rows.filter((row) => row.outcome === 'not_covered').map((row) => row.id),
  };
}

/** The first retrieval variant's hit rate, or undefined when there is no report. */
function primaryHitRate(report: RetrievalReport | undefined): { rate?: number; variant: string; items: number } | undefined {
  const variant = report?.variants[0];
  return variant === undefined ? undefined : { rate: variant.overall.rate, variant: variant.name, items: variant.overall.items };
}

/** The milestone report: retrieval hit@5 and answer correctness, each against its pass mark. */
function formatMilestoneReport(retrieval: RetrievalReport | undefined, correctness: CorrectnessScore | undefined, seedItems?: number): string {
  const lines = ['First milestone: Seed set scoring'];

  const hit = primaryHitRate(retrieval);
  const primary = retrieval?.variants[0];
  if (hit === undefined || retrieval === undefined) {
    lines.push(`  retrieval hit@5      not measured (run the retrieval eval)`);
  } else if (retrieval.k !== DEFAULT_K) {
    lines.push(
      `  retrieval hit@5      not measured: the retrieval report is hit@${retrieval.k}, which is not compared with the ${percent(PASS_MARKS.hitAt5)} mark`
    );
  } else {
    lines.push(
      `  retrieval hit@${retrieval.k}      ${percent(hit.rate)} over ${hit.items} items, pass mark ${percent(PASS_MARKS.hitAt5)}: ${verdictFor(hit.rate, PASS_MARKS.hitAt5)} (variant "${hit.variant}")`
    );
    if (primary?.pathWeights !== undefined) {
      lines.push('    note: this variant replaces the configured path weights (an experiment), not the engine as configured');
    }
    if (primary?.workedExamples === false) {
      lines.push('    note: this variant leaves the Worked examples out of the search (an experiment), not the engine as configured');
    }
    if (primary !== undefined && primary.skipped.length > 0) {
      lines.push(
        `    note: ${primary.skipped.length} of ${retrieval.items} items are not in this rate (not English and no searchQueryEn): ${primary.skipped.map((entry) => entry.id).join(', ')}`
      );
    }
  }

  if (correctness === undefined) {
    lines.push('  answer correctness   not measured (run the answer eval and grade its sheet)');
  } else {
    const suffix = correctness.complete ? '' : ` (provisional: ${correctness.total - correctness.graded} of ${correctness.total} answers not graded)`;
    lines.push(
      `  answer correctness   ${percent(correctness.correctRate)} (${correctness.correct} correct, ${correctness.partial} partial, ${correctness.incorrect} incorrect of ${correctness.graded} graded), pass mark ${percent(PASS_MARKS.correct)}: ${correctness.verdict}${suffix}`
    );
    lines.push(`  lenient (partial counts) ${percent(correctness.lenientRate)}`);
    for (const [kind, value] of Object.entries(correctness.byKind)) {
      lines.push(`    kind ${kind}: ${value.correct}/${value.graded} ${percent(value.correctRate)}`);
    }
    if (correctness.unrecognized.length > 0) {
      lines.push(`  unrecognized verdicts (not counted): ${correctness.unrecognized.join(', ')}`);
    }
    if (correctness.notCovered.items > 0) {
      const { refused, items, rate } = correctness.notCovered;
      lines.push(`  not_covered items refused   ${refused}/${items} ${percent(rate)} (scored from the outcome, no human verdict)`);
    }
    if (correctness.wronglyRefused.length > 0) {
      lines.push(`  answerable items refused as not_covered: ${correctness.wronglyRefused.join(', ')}`);
    }
    if (correctness.judgeAgreement !== undefined) {
      lines.push(`  LLM judge agreed with the human on ${correctness.judgeAgreement.agreed}/${correctness.judgeAgreement.compared}`);
    }
    const answered = correctness.total + correctness.notCovered.items;
    if (seedItems !== undefined && answered < seedItems) {
      lines.push(`  note: a subset, ${answered} of ${seedItems} Seed set items were answered`);
    }
  }
  return lines.join('\n');
}

export { scoreSheet, formatMilestoneReport };
export type { CorrectnessScore, NotCoveredScore };
