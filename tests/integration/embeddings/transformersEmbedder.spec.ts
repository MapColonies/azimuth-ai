import { describe, it, expect } from 'vitest';
import { TransformersEmbedder } from '@src/embeddings/transformersEmbedder';

/**
 * Loads the real bge-small-en-v1.5 model (downloads ~130 MB on first use), so it only runs when asked for:
 *   AZIMUTH_REAL_MODEL_TESTS=true [EMBEDDINGS_CACHE_DIR=./models] npm run test:integration
 */
const enabled = process.env.AZIMUTH_REAL_MODEL_TESTS === 'true';

function dot(a: number[], b: number[]): number {
  return a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
}

describe.runIf(enabled)('TransformersEmbedder (real model)', function () {
  const embedder = new TransformersEmbedder({
    model: 'Xenova/bge-small-en-v1.5',
    dimensions: 384,
    dtype: 'fp32',
    cacheDir: process.env.EMBEDDINGS_CACHE_DIR,
    allowRemoteModels: true,
    queryInstruction: 'Represent this sentence for searching relevant passages: ',
  });

  it('should produce normalized 384 dimension vectors that rank the relevant passage first', { timeout: 120000 }, async function () {
    const [elevation, symbols] = await embedder.embedPassages([
      'Elevation > Request\n\nSend a POST request to /points with the positions to get their heights.',
      'Symbols > Amenities\n\nCafes and pubs are drawn in brown on the openstreetmap carto style.',
    ]);
    const query = await embedder.embedQuery('How do I get the height of a coordinate?');

    expect(query).toHaveLength(384);
    expect(dot(query, query)).toBeCloseTo(1, 4);
    expect(dot(query, elevation!)).toBeGreaterThan(dot(query, symbols!));
  });

  it('should count tokens with the model tokenizer, without special tokens', { timeout: 120000 }, async function () {
    const counter = await embedder.getTokenCounter();

    expect(counter.count('')).toBe(0);
    expect(counter.count('hello world')).toBe(2);
  });
});
