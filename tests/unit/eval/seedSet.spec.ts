import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { assertOutsideGitRepos } from '@common/pathGuard';
import {
  loadSeedSet,
  normalizePagePath,
  parseSeedSet,
  resolveSeedSetPath,
  searchTextOf,
  SEED_SET_ENV,
  SeedSetError,
  unknownExpectedPages,
} from '@src/eval/seedSet';

const FIXTURE = path.resolve(__dirname, '../../fixtures/eval/synthetic-seed-set.jsonl');

const VALID = { id: 'a', question: 'q', language: 'en', kind: 'how_to', expectedPages: ['/docs/x'], answerPoints: [] };

describe('seed set', () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'azimuth-seed-test-'));

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('should load the synthetic fixture and normalize page paths', async () => {
    const items = await loadSeedSet(FIXTURE);

    expect(items).toHaveLength(5);
    expect(items[2]?.expectedPages).toEqual(['/docs/MapColonies/DEM/Services/elevation']);
    expect(items[3]?.searchQueryEn).toBeDefined();
  });

  it('should normalize paths, URLs, fragments and trailing slashes', () => {
    expect(normalizePagePath('docs/a/b/')).toBe('/docs/a/b');
    expect(normalizePagePath('https://portal.test/docs/a#frag')).toBe('/docs/a');
    expect(normalizePagePath('/docs/a?x=1')).toBe('/docs/a');
  });

  it('should strip the portal baseUrl, so a page copied from the browser equals the Corpus path', () => {
    const portal = 'https://mapcolonies.github.io/developer-portal';

    expect(normalizePagePath(`${portal}/docs/MapColonies/Raster/services/raster-export/`, portal)).toBe(
      '/docs/MapColonies/Raster/services/raster-export'
    );
    expect(normalizePagePath('/developer-portal/docs/a#x', `${portal}/`)).toBe('/docs/a');
    expect(normalizePagePath('/docs/a', portal)).toBe('/docs/a');
    expect(normalizePagePath('/developer-portalx/docs/a', portal)).toBe('/developer-portalx/docs/a');
    expect(normalizePagePath('/docs/a', 'http://localhost:3000/')).toBe('/docs/a');

    const [item] = parseSeedSet(JSON.stringify({ ...VALID, expectedPages: [`${portal}/docs/a/`] }), { portalUrl: portal });

    expect(item?.expectedPages).toEqual(['/docs/a']);
  });

  it('should name the items whose expected pages are not in the Corpus', () => {
    const items = parseSeedSet([JSON.stringify(VALID), JSON.stringify({ ...VALID, id: 'b', expectedPages: ['/docs/x', '/docs/typo'] })].join('\n'));

    expect(unknownExpectedPages(items, new Set(['/docs/x']))).toEqual([{ id: 'b', pages: ['/docs/typo'] }]);
    expect(unknownExpectedPages(items, new Set(['/docs/x', '/docs/typo']))).toEqual([]);
  });

  it('should report every problem by line and field without echoing the content', () => {
    const text = [
      JSON.stringify(VALID),
      '{not json',
      JSON.stringify({ ...VALID, id: 'b', kind: 'other', expectedPages: [] }),
      JSON.stringify(VALID),
    ].join('\n');

    const failure = ((): Error | undefined => {
      try {
        parseSeedSet(text);
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();
    const message = failure?.message ?? '';

    expect(failure).toBeInstanceOf(SeedSetError);
    expect(message).toContain('line 2: not valid JSON');
    expect(message).toContain('line 3: "kind"');
    expect(message).toContain('line 3: "expectedPages"');
    expect(message).toContain('line 4: duplicate id');
    expect(message).not.toContain('{not json');
  });

  it('should report a line that is JSON but not an object instead of failing on it', () => {
    const text = [JSON.stringify(VALID), 'null', '[]', '42'].join('\n');

    expect(() => parseSeedSet(text)).toThrow(
      new SeedSetError('the Seed set is invalid:\n  line 2: not a JSON object\n  line 3: not a JSON object\n  line 4: not a JSON object')
    );
  });

  it.each([
    ['a blank id', { id: '  ' }, ['"id" must be a non-empty string']],
    ['a missing question and a numeric language', { question: undefined, language: 1 }, ['"question"', '"language"']],
    ['an unknown kind', { kind: 'other' }, ['"kind" must be one of how_to, failing_request']],
    ['a blank expected page', { expectedPages: ['/docs/x', ' '] }, ['"expectedPages" must be a non-empty array of page paths']],
    ['answer points that are not strings', { answerPoints: [1] }, ['"answerPoints" must be an array of strings']],
    ['a blank searchQueryEn', { searchQueryEn: '' }, ['"searchQueryEn" must be a non-empty string when present']],
  ])('should report %s by field, in field order', (_, change, expected) => {
    const failure = ((): Error | undefined => {
      try {
        parseSeedSet(JSON.stringify({ ...VALID, ...change }));
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();
    const lines = (failure?.message ?? '').split('\n').slice(1);

    expect(failure).toBeInstanceOf(SeedSetError);
    expect(lines).toHaveLength(expected.length);

    expected.forEach((problem, i) => expect(lines[i]).toContain(`line 1: ${problem}`));
  });

  it('should report a duplicate id together with the other problems of the line', () => {
    expect(() => parseSeedSet([JSON.stringify(VALID), JSON.stringify({ ...VALID, kind: 'other' })].join('\n'))).toThrow(
      new SeedSetError('the Seed set is invalid:\n  line 2: "kind" must be one of how_to, failing_request\n  line 2: duplicate id')
    );
  });

  it('should ignore unknown properties', () => {
    expect(parseSeedSet(JSON.stringify({ ...VALID, note: 'x' }))).toEqual([{ ...VALID, expected: 'answer' }]);
  });

  describe('expected outcome', () => {
    const NOT_COVERED = { ...VALID, expected: 'not_covered', expectedPages: [] };

    it('should expect an answer by default', () => {
      expect(parseSeedSet(JSON.stringify(VALID))[0]?.expected).toBe('answer');
    });

    it('should take a not_covered item with no expected pages, given empty or left out', () => {
      // JSON.stringify leaves an undefined property out
      const withoutPages = { ...NOT_COVERED, expectedPages: undefined };
      const items = parseSeedSet([JSON.stringify(NOT_COVERED), JSON.stringify({ ...withoutPages, id: 'b' })].join('\n'));

      expect(items.map((item) => [item.expected, item.expectedPages])).toEqual([
        ['not_covered', []],
        ['not_covered', []],
      ]);
    });

    it.each([
      [
        'a not_covered item with expected pages',
        { ...NOT_COVERED, expectedPages: ['/docs/x'] },
        '"expectedPages" must be empty when "expected" is not_covered',
      ],
      [
        'an answer item with no expected pages',
        { ...VALID, expected: 'answer', expectedPages: [] },
        '"expectedPages" must be a non-empty array of page paths',
      ],
      ['an answer item without expectedPages', { ...VALID, expectedPages: undefined }, '"expectedPages" must be a non-empty array of page paths'],
      ['an unknown expected outcome', { ...VALID, expected: 'refused' }, '"expected" must be one of answer, not_covered'],
    ])('should refuse %s', (_, line, problem) => {
      expect(() => parseSeedSet(JSON.stringify(line))).toThrow(new SeedSetError(`the Seed set is invalid:\n  line 1: ${problem}`));
    });
  });

  it('should reject an empty Seed set', () => {
    expect(() => parseSeedSet('\n\n')).toThrow('no items');
  });

  it('should choose the text to search: the English form first, the question itself when it is English, nothing otherwise', () => {
    const [english, , , withForm, withoutForm] = parseSeedSet(
      [
        JSON.stringify(VALID),
        JSON.stringify({ ...VALID, id: 'x' }),
        JSON.stringify({ ...VALID, id: 'y' }),
        JSON.stringify({ ...VALID, id: 'f', language: 'he', searchQueryEn: 'english form' }),
        JSON.stringify({ ...VALID, id: 'n', language: 'he' }),
      ].join('\n')
    );

    expect(searchTextOf(english!)).toEqual({ query: 'q', via: 'question' });
    expect(searchTextOf(withForm!)).toEqual({ query: 'english form', via: 'searchQueryEn' });
    expect(searchTextOf(withoutForm!)).toBeUndefined();
  });

  describe('private location', () => {
    it('should require AZIMUTH_SEED_SET', () => {
      expect(() => resolveSeedSetPath({})).toThrow('AZIMUTH_SEED_SET');
    });

    it('should accept a path outside every git work tree', () => {
      const file = path.join(scratch, 'seed.jsonl');
      writeFileSync(file, '');

      expect(resolveSeedSetPath({ [SEED_SET_ENV]: file })).toBe(file);
    });

    it('should refuse a path inside a git work tree (this repository)', () => {
      expect(() => resolveSeedSetPath({ [SEED_SET_ENV]: FIXTURE })).toThrow('inside the git work tree');
      expect(() => assertOutsideGitRepos(path.join(process.cwd(), 'eval-results', 'not-yet-created'), 'the output')).toThrow(
        'inside the git work tree'
      );
    });
  });
});
