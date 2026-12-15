import type { ScoredChunk } from './indexes';

interface PathWeight {
  /** Page path prefix, e.g. `/docs/MapColonies/openstreetmap/osm-carto`. */
  prefix: string;
  /** Multiplier of the fused score. */
  weight: number;
}

function byScoreThenId(a: ScoredChunk, b: ScoredChunk): number {
  return b.score - a.score || a.chunk.id - b.chunk.id;
}

/**
 * Reciprocal rank fusion: every list contributes `1 / (k + rank)` (rank starting at 1) to each chunk it contains. Only ranks matter,
 * so lists with incomparable scores (cosine similarity and full text rank) merge fairly. Ties are broken by chunk id (deterministic).
 */
function reciprocalRankFusion(lists: readonly (readonly ScoredChunk[])[], k: number): ScoredChunk[] {
  const fused = new Map<number, ScoredChunk>();
  for (const list of lists) {
    list.forEach((item, index) => {
      const contribution = 1 / (k + index + 1);
      const existing = fused.get(item.chunk.id);
      fused.set(item.chunk.id, { chunk: item.chunk, score: (existing?.score ?? 0) + contribution });
    });
  }
  return [...fused.values()].sort(byScoreThenId);
}

/** The weight of the longest prefix matching `path`, 1 when none matches. */
function weightOf(path: string, weights: readonly PathWeight[]): number {
  let best: PathWeight | undefined;
  for (const candidate of weights) {
    if (path.startsWith(candidate.prefix) && (best === undefined || candidate.prefix.length > best.prefix.length)) {
      best = candidate;
    }
  }
  return best?.weight ?? 1;
}

/** Multiplies every score by the weight of its path and re-sorts. Without weights the list is returned as is. */
function applyPathWeights(chunks: readonly ScoredChunk[], weights: readonly PathWeight[]): ScoredChunk[] {
  if (weights.length === 0) {
    return [...chunks];
  }
  return chunks.map((item) => ({ chunk: item.chunk, score: item.score * weightOf(item.chunk.path, weights) })).sort(byScoreThenId);
}

export { reciprocalRankFusion, weightOf, applyPathWeights };
export type { PathWeight };
