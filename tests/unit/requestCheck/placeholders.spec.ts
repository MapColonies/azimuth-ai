import { describe, expect, it } from 'vitest';
import { buildSpecIndex, createPlaceholderResolver, deriveDocsPlaceholders, derivedPlaceholder, type CorpusLike } from '@src/requestCheck';
import { loadCorpusSlice, specInputs } from './helpers';

const index = buildSpecIndex(specInputs());

function corpusWith(path: string, code: string): CorpusLike {
  return { pages: [{ path, sections: [{ blocks: [{ type: 'code', code }] }] }] };
}

describe('host placeholders', () => {
  it('should be learned from the Corpus code blocks, one per spec, following the docs convention', () => {
    const learned = deriveDocsPlaceholders(index, loadCorpusSlice());

    expect(Object.fromEntries(learned)).toEqual({
      'elevation-openapi': '<ELEVATION_SERVICE_URL>',
      'feedback-api-openapi': '<FEEDBACK_API_URL>',
      'geocoding-openapi': '<GEOCODING_URL>',
    });
  });

  it('should be not learned from pages of another docs area (a /layers request in the raster docs is not the replica server)', () => {
    const raster = corpusWith('/docs/MapColonies/Raster/services/LayerParts/layer-parts', `curl '<LAYER_PARTS_QUERY_SERVICE_URL>/layers'`);

    expect(deriveDocsPlaceholders(index, raster).size).toBe(0);

    const vector = corpusWith('/docs/MapColonies/vector/Services/replication/info', `curl '<REPLICA_SERVER_URL>/layers'`);

    expect(deriveDocsPlaceholders(index, vector).get('replica-server-openapi')).toBe('<REPLICA_SERVER_URL>');
  });

  it('should take the most frequent name when the docs disagree, and ignore lower-case legacy names and unmatched paths', () => {
    const corpus: CorpusLike = {
      pages: [
        {
          path: '/docs/MapColonies/vector/Services/geocoding/info',
          sections: [
            {
              blocks: [
                {
                  type: 'code',
                  code: `curl '<GEO_URL>/lookup/coordinates?lat=1'\ncurl '<GEOCODING_URL>/lookup/coordinates?lat=1'\ncurl '<GEOCODING_URL>/search/query?query=a'`,
                },
                { type: 'code', code: `curl '<geocoding_url>/lookup/coordinates'\ncurl '<OTHER_SERVICE_URL>/nothing/here'` },
                { type: 'text', text: 'Use `<GEOCODING_URL>/search/location/regions`.' },
                { type: 'other' },
              ],
            },
          ],
        },
      ],
    };

    expect(deriveDocsPlaceholders(index, corpus).get('geocoding-openapi')).toBe('<GEOCODING_URL>');
  });

  it('should prefer config over the docs over a name derived from the spec id', () => {
    const resolve = createPlaceholderResolver(index, { 'geocoding-openapi': 'MY_GEO' }, loadCorpusSlice());

    expect(resolve('geocoding-openapi')).toEqual({ value: '<MY_GEO>', source: 'config' });
    expect(resolve('elevation-openapi')).toEqual({ value: '<ELEVATION_SERVICE_URL>', source: 'docs' });
    expect(resolve('replica-server-openapi')).toEqual({ value: '<REPLICA_SERVER_URL>', source: 'derived' });
    expect(createPlaceholderResolver(index)('elevation-openapi')).toEqual({ value: '<ELEVATION_URL>', source: 'derived' });
    expect(derivedPlaceholder('exporter-management-openapi')).toBe('<EXPORTER_MANAGEMENT_URL>');
  });
});
