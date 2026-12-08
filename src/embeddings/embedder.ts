import type { TokenCounter } from '@src/corpus/chunking/textSplitter';

/** Turns text into normalized vectors. Passages and search queries are embedded differently (instruction prefix). */
export interface Embedder {
  /** Stored with the vectors; a change of model id or dimensions re-ingests the corpus. */
  readonly modelId: string;
  readonly dimensions: number;
  /** Loads the model (once) and returns its tokenizer as a token counter. */
  getTokenCounter: () => Promise<TokenCounter>;
  embedPassages: (texts: string[]) => Promise<number[][]>;
  embedQuery: (text: string) => Promise<number[]>;
}
