// a quadratic scan turns 4x the input into 16x the time, a linear one stays near 4x
const GROWTH = 4;
const MAX_TIME_RATIO = 10;
// below this the timer and GC noise outweigh the work; a quadratic scan of a 100 KB input takes far longer than 10x this
const MIN_SMALL_MS = 5;
const RUNS = 3;
// a fixed time limit fails on a busy machine; only the ratio is the check, so the test timeout just has to be out of the way
const LINEAR_TIME_TEST_TIMEOUT_MS = 60_000;

interface Growth {
  largeMs: number;
  boundMs: number;
}

function timed(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

/** The fastest of up to three runs, stopping at the first under the bound: a busy machine slows one run without failing the test. */
function fastestRun(run: () => void, boundMs = 0): number {
  let fastest = Infinity;
  for (let attempt = 0; attempt < RUNS && fastest >= boundMs; attempt++) {
    fastest = Math.min(fastest, timed(run));
  }
  return fastest;
}

/**
 * Times `check` on an input of `size` and on a quarter of it. A linear check keeps `largeMs` under `boundMs`, which is
 * 10x the quarter-size time (at least 5 ms).
 */
function measureGrowth(check: (input: string) => unknown, build: (size: number) => string, size: number): Growth {
  const small = build(size / GROWTH);
  const large = build(size);
  check(small);

  const smallMs = Math.max(
    fastestRun(() => check(small)),
    MIN_SMALL_MS
  );
  const boundMs = smallMs * MAX_TIME_RATIO;

  return { largeMs: fastestRun(() => check(large), boundMs), boundMs };
}

export { LINEAR_TIME_TEST_TIMEOUT_MS, measureGrowth };
