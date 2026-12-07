/**
 * Downloads the embedding model into a directory, so the engine can run without access to the HuggingFace hub
 * (the Dockerfile runs it at build time; the image then sets EMBEDDINGS_CACHE_DIR and EMBEDDINGS_ALLOW_REMOTE_MODELS=false).
 *
 *   npm run model:download -- --cache-dir ./models [--model Xenova/bge-small-en-v1.5] [--dtype fp32]
 *
 * The defaults match services.embeddings in config/default.json.
 */
import path from 'node:path';
import { parseArgs } from 'node:util';
import { env, pipeline } from '@huggingface/transformers';

const { values } = parseArgs({
  options: {
    model: { type: 'string', default: 'Xenova/bge-small-en-v1.5' },
    dtype: { type: 'string', default: 'fp32' },
    'cache-dir': { type: 'string', default: './models' },
  },
});

const cacheDir = path.resolve(values['cache-dir']);
env.cacheDir = cacheDir;
env.allowRemoteModels = true;

const startedAt = Date.now();
const extractor = await pipeline('feature-extraction', values.model, { dtype: values.dtype as 'fp32' });
// one embedding proves the files are complete and loadable
const output = await extractor('warm up', { pooling: 'cls', normalize: true });
console.log(`downloaded ${values.model} (${values.dtype}, ${output.dims[1]} dimensions) to ${cacheDir} in ${Date.now() - startedAt} ms`);
await extractor.dispose();
