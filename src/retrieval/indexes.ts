import type { ChunkKind } from '@src/corpus/chunking/chunker';

/** A stored chunk as searches return it. */
export interface StoredChunk {
  id: number;
  path: string;
  anchor?: string;
  title: string;
  section?: string;
  kind: ChunkKind;
  ordinal: number;
  content: string;
}

export interface ScoredChunk {
  chunk: StoredChunk;
  /** Vector index: cosine similarity in [-1, 1]. Keyword index: a full text rank (only comparable within one result list). */
  score: number;
}

/** Narrows a search of the chunks of an ingestion. */
export interface SearchOptions {
  /** Chunks of these kinds are not searched (the eval harness measures retrieval without `worked_example` chunks). */
  excludeKinds?: readonly ChunkKind[];
}

/**
 * Nearest-neighbour search over the chunk embeddings of one ingestion. Kept behind this interface so an in-memory implementation can
 * replace pgvector where the extension is unavailable (spec §7) without touching retrieval or answering.
 */
export interface VectorIndex {
  /** The `limit` chunks most similar to `embedding`, most similar first. */
  search: (ingestionId: number, embedding: readonly number[], limit: number, options?: SearchOptions) => Promise<ScoredChunk[]>;
}

/** Keyword (full text) search over the chunks of one ingestion. */
export interface KeywordIndex {
  /** The `limit` best matching chunks, best first; empty when the query has no searchable terms. */
  search: (ingestionId: number, query: string, limit: number, options?: SearchOptions) => Promise<ScoredChunk[]>;
}
