import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import type { Embedder } from '@src/embeddings/embedder';
import type { ActiveIngestion } from '@src/corpus/corpusRepository';
import { applyPathWeights, reciprocalRankFusion, type PathWeight } from './fusion';
import type { KeywordIndex, ScoredChunk, VectorIndex } from './indexes';
import { groupIntoSources, type SourceWithPassages } from './sources';

// the lowest cosine similarity, reported when the corpus has no chunks at all
const NO_SIMILARITY = -1;

export interface RetrievalResult {
  /** The top-K chunks after fusion and path weights, best first; `score` is the weighted fused score. */
  chunks: ScoredChunk[];
  /** The chunks grouped into numbered, citable sources. */
  sources: SourceWithPassages[];
  /** The highest cosine similarity between the query and any chunk (-1 when the corpus is empty), compared with the relevance floor. */
  bestSimilarity: number;
}

/** Per call replacements of config values; the eval harness compares path weights and ranks deeper than the LLM is shown. */
export interface RetrievalOverrides {
  pathWeights?: readonly PathWeight[];
  topK?: number;
  /** `false` searches without the Worked example chunks (default: they are searched like any other chunk). */
  includeWorkedExamples?: boolean;
}

/**
 * Hybrid search: pgvector cosine top-N and Postgres full text top-N, merged by reciprocal rank fusion, multiplied by the configured
 * per-path weights, cut to top-K and grouped into sources. Needs no LLM, so the eval harness can measure hit@5 with it alone.
 */
@injectable()
export class HybridRetriever {
  public constructor(
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(SERVICES.EMBEDDER) private readonly embedder: Embedder,
    @inject(SERVICES.VECTOR_INDEX) private readonly vectorIndex: VectorIndex,
    @inject(SERVICES.KEYWORD_INDEX) private readonly keywordIndex: KeywordIndex
  ) {}

  /**
   * Whether this replica can search the vectors of an ingestion: they must come from its own embedding model. During a rollout that
   * changes the model, a replica on the other model would get a pgvector error (other dimensions) or meaningless similarities.
   */
  public matchesEmbedding(ingestion: Pick<ActiveIngestion, 'embeddingModel' | 'embeddingDimensions'>): boolean {
    return ingestion.embeddingModel === this.embedder.modelId && ingestion.embeddingDimensions === this.embedder.dimensions;
  }

  /** Searches the chunks of the ingestion `ingestionId` (the active one, read once by the caller so both searches see the same corpus). */
  public async retrieve(ingestionId: number, query: string, overrides: RetrievalOverrides = {}): Promise<RetrievalResult> {
    const { candidates, rrfK, ...configured } = this.config.get('services.retrieval');
    const topK = overrides.topK ?? configured.topK;
    const pathWeights = overrides.pathWeights ?? configured.pathWeights;
    const searchOptions = overrides.includeWorkedExamples === false ? { excludeKinds: ['worked_example'] as const } : {};
    const embedding = await this.embedder.embedQuery(query);
    const [byVector, byKeyword] = await Promise.all([
      this.vectorIndex.search(ingestionId, embedding, candidates, searchOptions),
      this.keywordIndex.search(ingestionId, query, candidates, searchOptions),
    ]);

    const fused = applyPathWeights(reciprocalRankFusion([byVector, byKeyword], rrfK), pathWeights);
    const chunks = fused.slice(0, topK);
    return {
      chunks,
      sources: groupIntoSources(
        chunks.map((item) => item.chunk),
        this.config.get('services.portal.url')
      ),
      bestSimilarity: byVector[0]?.score ?? NO_SIMILARITY,
    };
  }
}
