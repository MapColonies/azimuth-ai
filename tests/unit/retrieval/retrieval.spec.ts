import { describe, it, expect } from 'vitest';
import { applyPathWeights, reciprocalRankFusion, weightOf } from '@src/retrieval/fusion';
import type { ScoredChunk, StoredChunk } from '@src/retrieval/indexes';
import { toKeywordQuery } from '@src/retrieval/pgIndexes';
import { buildSourceUrl, groupIntoSources, toPublicSource } from '@src/retrieval/sources';

function chunk(id: number, overrides: Partial<StoredChunk> = {}): StoredChunk {
  return { id, path: `/docs/p${id}`, title: `Page ${id}`, kind: 'page', ordinal: id, content: `content ${id}`, ...overrides };
}

function scored(ids: number[], overrides: Partial<StoredChunk> = {}): ScoredChunk[] {
  return ids.map((id, i) => ({ chunk: chunk(id, overrides), score: 1 - i / 10 }));
}

describe('retrieval', () => {
  describe('reciprocalRankFusion', () => {
    it('should sum 1 / (k + rank) over the lists', () => {
      const fused = reciprocalRankFusion([scored([1, 2, 3]), scored([3, 1])], 60);

      expect(fused.map((item) => item.chunk.id)).toEqual([1, 3, 2]);
      expect(fused[0]?.score).toBeCloseTo(1 / 61 + 1 / 62);
      expect(fused[1]?.score).toBeCloseTo(1 / 63 + 1 / 61);
      expect(fused[2]?.score).toBeCloseTo(1 / 62);
    });

    it('should break ties by chunk id and ignore the original scores', () => {
      const fused = reciprocalRankFusion([scored([5]), [{ chunk: chunk(4), score: 999 }]], 60);

      expect(fused.map((item) => item.chunk.id)).toEqual([4, 5]);
    });

    it('should return nothing for empty lists', () => {
      expect(reciprocalRankFusion([[], []], 60)).toEqual([]);
    });
  });

  describe('path weights', () => {
    const weights = [
      { prefix: '/docs/MapColonies/openstreetmap', weight: 0.5 },
      { prefix: '/docs/MapColonies/openstreetmap/osm-carto', weight: 0.2 },
    ];

    it('should use the longest matching prefix, and 1 without a match', () => {
      expect(weightOf('/docs/MapColonies/openstreetmap/osm-carto/symbols', weights)).toBe(0.2);
      expect(weightOf('/docs/MapColonies/openstreetmap/nominatim/search', weights)).toBe(0.5);
      expect(weightOf('/docs/MapColonies/DEM/elevation', weights)).toBe(1);
    });

    it('should multiply scores and re-rank', () => {
      const ranked = [
        { chunk: chunk(1, { path: '/docs/MapColonies/openstreetmap/osm-carto/symbols' }), score: 0.03 },
        { chunk: chunk(2, { path: '/docs/MapColonies/DEM/elevation' }), score: 0.02 },
      ];

      const weighted = applyPathWeights(ranked, weights);

      expect(weighted.map((item) => item.chunk.id)).toEqual([2, 1]);
      expect(weighted[1]?.score).toBeCloseTo(0.006);
    });

    it('should keep the order without weights (the default)', () => {
      const ranked = scored([3, 1, 2]);

      expect(applyPathWeights(ranked, [])).toEqual(ranked);
    });
  });

  describe('toKeywordQuery', () => {
    it('should OR the significant words and keep identifiers whole', () => {
      expect(toKeywordQuery('How do I find the bounding box of a raster layer?')).toBe('find or bounding or box or raster or layer');
      expect(toKeywordQuery('Where is the x-api-key header? productSubType or productType')).toBe(
        'x-api-key or header or productsubtype or producttype'
      );
    });

    it('should be empty when nothing is searchable', () => {
      expect(toKeywordQuery('how do I ?')).toBe('');
    });
  });

  describe('sources', () => {
    it('should build absolute portal URLs with an optional anchor', () => {
      expect(buildSourceUrl('https://mapcolonies.github.io/developer-portal/', '/docs/a/b', 'my-heading')).toBe(
        'https://mapcolonies.github.io/developer-portal/docs/a/b#my-heading'
      );
      expect(buildSourceUrl('https://portal.test', '/docs/a')).toBe('https://portal.test/docs/a');
    });

    it('should group chunks by (path, anchor) in rank order, with passages in document order', () => {
      const ranked = [
        chunk(7, { path: '/docs/x', anchor: 'b', section: 'B', ordinal: 9 }),
        chunk(3, { path: '/docs/y', title: 'Y', kind: 'openapi', section: 'GET /a', ordinal: 20 }),
        chunk(5, { path: '/docs/x', anchor: 'b', section: 'B', ordinal: 8 }),
        chunk(6, { path: '/docs/y', title: 'Y', kind: 'openapi', section: 'POST /b', ordinal: 21 }),
        chunk(8, { path: '/docs/x', anchor: 'c', ordinal: 10 }),
      ];

      const sources = groupIntoSources(ranked, 'https://portal.test/dp');

      expect(sources.map(toPublicSource)).toEqual([
        { id: 1, title: 'Page 7', section: 'B', url: 'https://portal.test/dp/docs/x#b', kind: 'page' },
        { id: 2, title: 'Y', section: 'GET /a, POST /b', url: 'https://portal.test/dp/docs/y', kind: 'openapi' },
        { id: 3, title: 'Page 8', url: 'https://portal.test/dp/docs/x#c', kind: 'page' },
      ]);
      expect(sources[0]?.passages.map((passage) => passage.id)).toEqual([5, 7]);
    });

    it('should cite a Worked example at the linked portal page: its title, section and url, flagged as worked_example', () => {
      // the chunk of an example is stored with the path, anchor, title and section of the page it links to (never anything of the chat)
      const ranked = [
        chunk(9, { path: '/docs/x', anchor: 'b', title: 'Page X', section: 'Heading B', kind: 'worked_example', ordinal: 30 }),
        chunk(2, { path: '/docs/z', title: 'Z', ordinal: 3 }),
      ];

      const sources = groupIntoSources(ranked, 'https://portal.test/dp');

      expect(sources.map(toPublicSource)).toEqual([
        { id: 1, title: 'Page X', section: 'Heading B', url: 'https://portal.test/dp/docs/x#b', kind: 'worked_example' },
        { id: 2, title: 'Z', url: 'https://portal.test/dp/docs/z', kind: 'page' },
      ]);
    });

    it('should flag a page source worked_example when an example of the same section ranks among its passages, whichever ranks first', () => {
      const ranked = [
        chunk(1, { path: '/docs/x', anchor: 'b', section: 'B', ordinal: 5 }),
        chunk(2, { path: '/docs/x', anchor: 'b', section: 'B', kind: 'worked_example', ordinal: 40 }),
      ];

      const [source, ...rest] = groupIntoSources(ranked, 'https://portal.test/dp');

      expect(rest).toEqual([]);
      expect(source).toMatchObject({ kind: 'worked_example', url: 'https://portal.test/dp/docs/x#b' });
      expect(source?.passages.map((passage) => passage.id)).toEqual([1, 2]);
    });
  });
});
