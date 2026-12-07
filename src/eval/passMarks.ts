/** The first milestone's pass marks (MAPCO-12493, spec §9). */
const PASS_MARKS = {
  /** Share of Seed set questions whose expected page is among the top 5 retrieved pages. */
  hitAt5: 0.85,
  /** Share of graded answers a human marked correct. */
  correct: 0.7,
} as const;

/** `PASS`/`FAIL` against a pass mark; `NO_DATA` when nothing was measured. */
type MarkVerdict = 'PASS' | 'FAIL' | 'NO_DATA';

function verdictFor(rate: number | undefined, mark: number): MarkVerdict {
  if (rate === undefined) {
    return 'NO_DATA';
  }
  return rate >= mark ? 'PASS' : 'FAIL';
}

const PERCENT = 100;

function percent(rate: number | undefined): string {
  return rate === undefined ? 'n/a' : `${(rate * PERCENT).toFixed(1)}%`;
}

function rateOf(count: number, total: number): number | undefined {
  return total === 0 ? undefined : count / total;
}

/** Indent of the JSON result files. */
const JSON_INDENT = 2;
/** How many characters of a Corpus version identify it in reports. */
const SHORT_VERSION_LENGTH = 12;

export { PASS_MARKS, verdictFor, percent, rateOf, PERCENT, JSON_INDENT, SHORT_VERSION_LENGTH };
export type { MarkVerdict };
