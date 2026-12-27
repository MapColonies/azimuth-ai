import type { Embedder } from '@src/embeddings/embedder';
import type { SeedSetData } from './types';

/** A containment match needs the shorter text to have at least this many words, so a two-word seed question does not match everything. */
const MIN_CONTAINED_WORDS = 4;
const SEED_EMBED_BATCH = 32;
/** A question this close under the similarity threshold is a near miss: not an overlap, but worth a reviewer's look. */
const NEAR_MISS_MARGIN = 0.05;

/** Lower case, canonical (NFKC) letters and digits only, single spaces: two texts that differ in case, punctuation or spacing compare equal. */
function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Whether two texts are the same after normalization, or the shorter (long enough) is contained in the longer, on word boundaries. */
function normalizedMatch(a: string, b: string): boolean {
  const [shorter = '', longer = ''] = [normalizeText(a), normalizeText(b)].sort((x, y) => x.length - y.length);
  if (shorter === '') {
    return false;
  }
  if (shorter === longer) {
    return true;
  }
  return shorter.split(' ').length >= MIN_CONTAINED_WORDS && ` ${longer} `.includes(` ${shorter} `);
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

interface SeedOverlap {
  seedId: string;
  by: 'text' | 'similarity';
  /** The cosine similarity that decided it (`by` similarity) or the best one found (`by` text, when computed). */
  similarity?: number;
}

interface SeedNearMiss {
  seedId: string;
  similarity: number;
}

interface SeedCheck {
  overlap?: SeedOverlap;
  /** The closest Seed set question under the threshold, when within `NEAR_MISS_MARGIN` of it. Only without an `overlap`. */
  nearMiss?: SeedNearMiss;
}

/**
 * Finds the Seed set questions a Worked example question overlaps: the same text after normalization (or one contained in the
 * other), or an embedding cosine similarity of at least `threshold`. The Seed set is embedded here, in memory and once per run, with
 * the engine's embedder; none of it is stored.
 */
class SeedOverlapChecker {
  private constructor(
    private readonly seed: SeedSetData,
    private readonly seedVectors: { seedId: string; vector: number[] }[],
    private readonly embedder: Embedder,
    private readonly threshold: number
  ) {}

  public static async create(seed: SeedSetData, embedder: Embedder, threshold: number): Promise<SeedOverlapChecker> {
    const texts = seed.entries.flatMap((entry) => entry.texts.map((text) => ({ seedId: entry.id, text })));
    const seedVectors: { seedId: string; vector: number[] }[] = [];
    for (let start = 0; start < texts.length; start += SEED_EMBED_BATCH) {
      const batch = texts.slice(start, start + SEED_EMBED_BATCH);
      const vectors = await embedder.embedPassages(batch.map((entry) => entry.text));
      batch.forEach((entry, i) => seedVectors.push({ seedId: entry.seedId, vector: vectors[i] as number[] }));
    }
    return new SeedOverlapChecker(seed, seedVectors, embedder, threshold);
  }

  /** The first overlap of `question` with the Seed set, or `undefined`. */
  public async find(question: string): Promise<SeedOverlap | undefined> {
    return (await this.check(question)).overlap;
  }

  /** The overlap of `question` with the Seed set, if any; else its near miss, if any. */
  public async check(question: string): Promise<SeedCheck> {
    for (const entry of this.seed.entries) {
      if (entry.texts.some((text) => normalizedMatch(question, text))) {
        return { overlap: { seedId: entry.id, by: 'text' } };
      }
    }
    if (this.seedVectors.length === 0) {
      return {};
    }
    const [vector] = await this.embedder.embedPassages([question]);
    let best: SeedNearMiss | undefined;
    for (const candidate of this.seedVectors) {
      const similarity = cosine(vector as number[], candidate.vector);
      if (best === undefined || similarity > best.similarity) {
        best = { seedId: candidate.seedId, similarity };
      }
    }
    if (best === undefined) {
      return {};
    }
    if (best.similarity >= this.threshold) {
      return { overlap: { seedId: best.seedId, by: 'similarity', similarity: best.similarity } };
    }
    return best.similarity >= this.threshold - NEAR_MISS_MARGIN ? { nearMiss: best } : {};
  }
}

export { normalizeText, normalizedMatch, cosine, SeedOverlapChecker };
export type { SeedOverlap, SeedCheck, SeedNearMiss };
