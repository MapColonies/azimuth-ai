import { describe, expect, it } from 'vitest';
import { examplesGuardProblem } from '@src/eval/examplesGuard';

const CURRENT = 'a'.repeat(64);

describe('examplesGuardProblem', function () {
  it('should accept an ingestion without Worked examples, whatever Seed set it saw', function () {
    expect(examplesGuardProblem({ exampleChunks: 0, ingestedSeedSetHash: null, currentSeedSetHash: CURRENT })).toBeUndefined();
  });

  it('should accept examples that were checked against this very Seed set', function () {
    expect(examplesGuardProblem({ exampleChunks: 3, ingestedSeedSetHash: CURRENT, currentSeedSetHash: CURRENT })).toBeUndefined();
  });

  it('should refuse examples that were checked against no Seed set (an engine without AZIMUTH_SEED_SET)', function () {
    const problem = examplesGuardProblem({ exampleChunks: 3, ingestedSeedSetHash: null, currentSeedSetHash: CURRENT });

    expect(problem).toContain('3 Worked example chunks');
    expect(problem).toContain('checked against no Seed set');
    expect(problem).toContain('CORPUS_URL');
  });

  it('should refuse examples that were checked against another Seed set', function () {
    const problem = examplesGuardProblem({ exampleChunks: 1, ingestedSeedSetHash: 'b'.repeat(64), currentSeedSetHash: CURRENT });

    expect(problem).toContain(`Seed set ${'b'.repeat(12)}`);
  });
});
