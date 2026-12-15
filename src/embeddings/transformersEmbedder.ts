import type { Logger } from '@map-colonies/js-logger';
import type { FeatureExtractionPipeline } from '@huggingface/transformers';
import type { TokenCounter } from '@src/corpus/chunking/textSplitter';
import type { Embedder } from './embedder';

export interface TransformersEmbedderOptions {
  /** HuggingFace model id, e.g. `Xenova/bge-small-en-v1.5`. */
  model: string;
  dimensions: number;
  dtype: string;
  /** Where model files are cached; undefined keeps the library default. */
  cacheDir?: string;
  allowRemoteModels: boolean;
  /** Prepended to queries only (BGE: "Represent this sentence for searching relevant passages: "). */
  queryInstruction: string;
}

/**
 * Local embeddings with @huggingface/transformers (ONNX runtime, CPU). BGE models use the CLS token embedding, normalized, so the
 * cosine similarity is the dot product.
 */
export class TransformersEmbedder implements Embedder {
  private extractor?: Promise<FeatureExtractionPipeline>;

  public constructor(
    private readonly options: TransformersEmbedderOptions,
    private readonly logger?: Logger
  ) {}

  public get modelId(): string {
    return this.options.model;
  }

  public get dimensions(): number {
    return this.options.dimensions;
  }

  public async getTokenCounter(): Promise<TokenCounter> {
    const extractor = await this.load();
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the tokenizer option name
    return { count: (text: string): number => extractor.tokenizer.encode(text, { add_special_tokens: false }).length };
  }

  public async embedPassages(texts: string[]): Promise<number[][]> {
    return this.embed(texts);
  }

  public async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embed([this.options.queryInstruction + text]);
    return vector as number[];
  }

  private async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    const extractor = await this.load();
    const output = await extractor(texts, { pooling: 'cls', normalize: true });
    const vectors = output.tolist() as number[][];
    const actual = vectors[0]?.length;
    if (actual !== this.options.dimensions) {
      throw new Error(
        `embedding model ${this.options.model} produced ${actual} dimensions, services.embeddings.dimensions is ${this.options.dimensions}`
      );
    }
    return vectors;
  }

  private async load(): Promise<FeatureExtractionPipeline> {
    this.extractor ??= this.createExtractor().catch((error: unknown) => {
      // let a later call retry, e.g. after a transient download failure
      this.extractor = undefined;
      throw error;
    });
    return this.extractor;
  }

  private async createExtractor(): Promise<FeatureExtractionPipeline> {
    const { env, pipeline } = await import('@huggingface/transformers');
    env.allowRemoteModels = this.options.allowRemoteModels;
    if (this.options.cacheDir !== undefined) {
      env.cacheDir = this.options.cacheDir;
    }
    const startedAt = performance.now();
    const extractor = await pipeline('feature-extraction', this.options.model, { dtype: this.options.dtype as 'fp32' });
    this.logger?.info({
      msg: 'embedding model loaded',
      model: this.options.model,
      dtype: this.options.dtype,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return extractor;
  }
}
