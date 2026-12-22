import { SHORT_VERSION_LENGTH } from './passMarks';

interface ExamplesGuardInput {
  /** `worked_example` chunks of the ingestion the eval is about to measure. */
  exampleChunks: number;
  /** The sha256 of the Seed set file the ingestion checked its examples against; null when it checked none. */
  ingestedSeedSetHash: string | null | undefined;
  /** The sha256 of the Seed set file the eval runs with. */
  currentSeedSetHash: string;
}

/**
 * The held-out guarantee, so the Seed set scores stay honest: no Seed set question may also be a Worked example. Worked examples that
 * were never compared to the Seed set being scored can overlap it. The engine on a cluster has no Seed set, so the ingestion an eval
 * finds in its schema may hold examples that nobody checked. Returns what is wrong with using it, or `undefined` when it holds no
 * examples or checked them against this very Seed set.
 */
function examplesGuardProblem(input: ExamplesGuardInput): string | undefined {
  if (input.exampleChunks === 0 || input.ingestedSeedSetHash === input.currentSeedSetHash) {
    return undefined;
  }
  const ingested =
    input.ingestedSeedSetHash === null || input.ingestedSeedSetHash === undefined
      ? 'no Seed set'
      : `Seed set ${input.ingestedSeedSetHash.slice(0, SHORT_VERSION_LENGTH)}`;
  return (
    `the ingestion this schema holds has ${input.exampleChunks} Worked example chunks that were checked against ${ingested}, not against ` +
    `the Seed set of this run (${input.currentSeedSetHash.slice(0, SHORT_VERSION_LENGTH)}), so they may overlap it and inflate the scores: ` +
    'set CORPUS_URL (or pass --corpus) together with WORKED_EXAMPLES_URL and AZIMUTH_SEED_SET, so that the ingestion vets the examples ' +
    'against this Seed set again, or use a schema without Worked examples'
  );
}

export { examplesGuardProblem };
export type { ExamplesGuardInput };
