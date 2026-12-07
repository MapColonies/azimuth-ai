import { describe, it, expect } from 'vitest';
import { chunkCorpus, packGroup, type ChunkGroup } from '@src/corpus/chunking/chunker';
import { chunkOpenApiSpec, renderSchema } from '@src/corpus/chunking/openapiChunker';
import { splitToFit, tailWithin } from '@src/corpus/chunking/textSplitter';
import type { AzimuthCorpus } from '@src/corpus/types';
import { loadFixtureCorpus, wordCounter } from '../../helpers/fakes';

const OPTIONS = { maxTokens: 60, overlapTokens: 8 };

function words(count: number, prefix = 'w'): string {
  return Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(' ');
}

function group(units: ChunkGroup['units']): ChunkGroup {
  return { path: '/docs/a', anchor: 'sec', title: 'Page', section: 'Sec', kind: 'page', header: 'Page > Sec', units };
}

describe('chunker', () => {
  describe('chunkCorpus', () => {
    it('should give every chunk the page title, heading path and tab labels as context', () => {
      const chunks = chunkCorpus(loadFixtureCorpus(), wordCounter, { maxTokens: 480, overlapTokens: 64 });

      const request = chunks.find((chunk) => chunk.anchor === 'request');

      expect(request).toMatchObject({ path: '/docs/MapColonies/DEM/Services/elevation', title: 'Elevation', section: 'Request', kind: 'page' });
      expect(request?.content.startsWith('Elevation > Request\n\n')).toBe(true);
      expect(request?.content).toContain('[Tab: curl]\n```bash\ncurl -X POST');

      const bbox = chunks.find((chunk) => chunk.anchor === 'bounding-box');

      // a first H1 that differs from the title is the outermost heading (as built amendment)
      expect(bbox?.content.split('\n')[0]).toBe('Catalog > Raster Catalog Service > Bounding box of a layer');
      expect(bbox?.content).toContain('File: getRecords.xml');
    });

    it('should skip sections without blocks and put the page description in the first chunk', () => {
      const chunks = chunkCorpus(loadFixtureCorpus(), wordCounter, { maxTokens: 480, overlapTokens: 64 });

      expect(chunks.find((chunk) => chunk.anchor === 'diagram')).toBeUndefined();
      expect(chunks[0]?.content).toBe(
        'Elevation\n\nHeights of geographic positions.\n\nThe elevation service returns terrain heights for positions.'
      );
    });

    it('should number chunks in corpus order and append the OpenAPI operations after the pages', () => {
      const chunks = chunkCorpus(loadFixtureCorpus(), wordCounter, { maxTokens: 480, overlapTokens: 64 });

      expect(chunks.map((chunk) => chunk.ordinal)).toEqual(chunks.map((_, i) => i));
      expect(chunks.map((chunk) => chunk.kind)).toEqual(['page', 'page', 'page', 'page', 'openapi', 'openapi']);
    });

    it('should tolerate a corpus without pages or specs', () => {
      const empty: AzimuthCorpus = { schemaVersion: 1, version: 'v', generatedAt: '', pages: [], openapi: [] };

      expect(chunkCorpus(empty, wordCounter, OPTIONS)).toEqual([]);
    });
  });

  describe('packGroup', () => {
    it('should keep small units together in one chunk', () => {
      const chunks = packGroup(
        group([
          { text: 'first paragraph', isCode: false },
          { text: 'second paragraph', isCode: false },
        ]),
        wordCounter,
        OPTIONS
      );

      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.content).toBe('Page > Sec\n\nfirst paragraph\n\nsecond paragraph');
      expect(chunks[0]?.tokens).toBe(7);
    });

    it('should never exceed maxTokens and overlap consecutive chunks of a section', () => {
      const chunks = packGroup(
        group([
          { text: words(40, 'a'), isCode: false },
          { text: words(40, 'b'), isCode: false },
          { text: words(40, 'c'), isCode: false },
        ]),
        wordCounter,
        OPTIONS
      );

      expect(chunks.length).toBeGreaterThanOrEqual(3);

      chunks.forEach((chunk) => expect(chunk.tokens).toBeLessThanOrEqual(OPTIONS.maxTokens));

      // the second chunk starts with the tail of the first one's text
      expect(chunks[1]?.content).toContain('…a32 a33 a34 a35 a36 a37 a38 a39');

      chunks.forEach((chunk) => expect(chunk.content.startsWith('Page > Sec\n\n')).toBe(true));
    });

    it('should split a text unit that alone exceeds the budget', () => {
      const chunks = packGroup(group([{ text: words(150), isCode: false }]), wordCounter, OPTIONS);

      expect(chunks.length).toBeGreaterThan(2);

      chunks.forEach((chunk) => expect(chunk.tokens).toBeLessThanOrEqual(OPTIONS.maxTokens));

      expect(chunks.map((chunk) => chunk.content).join(' ')).toContain('w149');
    });

    it('should keep a code block whole when it fits, and never use code as overlap', () => {
      const code = '```bash\n' + words(30, 'x') + '\n```';
      const chunks = packGroup(
        group([
          { text: code, isCode: true },
          { text: words(40, 'p'), isCode: false },
        ]),
        wordCounter,
        OPTIONS
      );

      expect(chunks).toHaveLength(2);
      expect(chunks[0]?.content).toBe(`Page > Sec\n\n${code}`);
      expect(chunks[1]?.content).not.toContain('x29');
    });

    it('should split an oversized code block by lines and reopen the fence in every piece', () => {
      const lines = Array.from({ length: 30 }, (_, i) => `line${i} a b c`).join('\n');
      const chunks = packGroup(group([{ text: `[Tab: curl]\n\`\`\`bash\n${lines}\n\`\`\``, isCode: true }]), wordCounter, OPTIONS);

      expect(chunks.length).toBeGreaterThan(1);

      for (const chunk of chunks) {
        expect(chunk.tokens).toBeLessThanOrEqual(OPTIONS.maxTokens);
        expect(chunk.content).toMatch(/\[Tab: curl\]\n```bash\n[\s\S]*\n```$/);
      }

      expect(chunks.map((chunk) => chunk.content).join('\n')).toContain('line29 a b c');
    });
  });

  describe('textSplitter', () => {
    it('should prefer paragraph boundaries', () => {
      expect(splitToFit('a b c\n\nd e f', 4, wordCounter)).toEqual(['a b c\n\n', 'd e f']);
    });

    it('should fall back to words, then characters', () => {
      expect(splitToFit('a b c d', 2, wordCounter)).toEqual(['a b ', 'c d']);
      expect(splitToFit('abc', 0, { count: (text) => text.length - 1 })).toEqual(['a', 'b', 'c']);
    });

    it('should take the longest tail within a budget', () => {
      expect(tailWithin('a b c d e', 2, wordCounter)).toBe('d e');
      expect(tailWithin('a b c', 0, wordCounter)).toBe('');
    });
  });

  describe('openapi', () => {
    it('should write an overview chunk and one chunk per operation, cited at the API page', () => {
      const [spec] = loadFixtureCorpus().openapi;
      const groups = chunkOpenApiSpec(spec!);

      expect(groups).toHaveLength(2);
      expect(groups.every((g) => g.path === '/docs/MapColonies/dem/services/elevation/api' && g.kind === 'openapi')).toBe(true);
      expect(groups[0]?.units.map((unit) => unit.text).join('\n')).toContain('Operations:\n- POST /points');

      const operation = groups[1]!;

      expect(operation.section).toBe('POST /points');
      expect(operation.header).toBe('dem-heights (OpenAPI) > POST /points');

      const text = operation.units.map((unit) => unit.text).join('\n\n');

      expect(text).toContain('POST /points (operationId: pointsHeight)\nSummary: get points heights');
      expect(text).toContain('- token (query, optional): string — authentication token');
      expect(text).toContain('Request body (required)\napplication/json: {\n  positions*: array of {');
      expect(text).toContain('productType: "DTM" | "DSM" | "MIXED" (default "MIXED")');
      expect(text).toContain('Response 401: No token');
    });

    it('should render references, combinators and recursion compactly', () => {
      const doc = {
        components: {
          schemas: {
            node: { type: 'object', properties: { child: { $ref: '#/components/schemas/node' } } },
            choice: { oneOf: [{ type: 'string' }, { type: 'integer', format: 'int32' }] },
          },
        },
      };

      expect(renderSchema({ $ref: '#/components/schemas/node' }, doc)).toBe('{\n  child: node\n}');
      expect(renderSchema({ $ref: '#/components/schemas/choice' }, doc)).toBe('one of (string | integer(int32))');
      expect(renderSchema({ type: 'array', items: { type: 'string' }, minItems: 1 }, doc)).toBe('array of string (minItems 1)');
      expect(renderSchema({ $ref: 'other.yaml#/x' }, doc)).toBe('any');
    });
  });
});
