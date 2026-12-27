import { describe, expect, it } from 'vitest';
import { cosine, normalizedMatch, normalizeText, SeedOverlapChecker } from '@src/workedExamples/seedOverlap';
import { HashingEmbedder } from '../../helpers/fakes';

describe('Seed set overlap', function () {
  describe('normalizeText', function () {
    it('should ignore case, punctuation, spacing and width variants', function () {
      expect(normalizeText('  Why is my  request REJECTED?! ')).toBe('why is my request rejected');
      expect(normalizeText('ＤＥＭ  heights…')).toBe('dem heights');
    });

    it('should keep Hebrew letters', function () {
      expect(normalizeText('איך מקבלים גבהים?')).toBe('איך מקבלים גבהים');
    });
  });

  describe('normalizedMatch', function () {
    it('should match texts that are equal after normalization', function () {
      expect(normalizedMatch('How do I get heights?', 'how do i get HEIGHTS')).toBe(true);
    });

    it('should match a question contained in a longer one, on word boundaries, when it has enough words', function () {
      expect(normalizedMatch('how do I get heights', 'Hi, how do I get heights of points in DEM? Thanks')).toBe(true);
      expect(normalizedMatch('get heights', 'how do I get heights of points')).toBe(false);
      expect(normalizedMatch('how do I get hei', 'how do I get heights of points')).toBe(false);
    });

    it('should not match different questions or empty text', function () {
      expect(normalizedMatch('how do I get heights', 'which style draws cafes in brown')).toBe(false);
      expect(normalizedMatch('', '')).toBe(false);
    });
  });

  describe('SeedOverlapChecker', function () {
    const seed = {
      hash: 'h',
      entries: [
        { id: 's1', texts: ['Why does the elevation service answer 400 for my points request', 'elevation points request returns 400'] },
        { id: 's2', texts: ['Which style draws cafes in brown'] },
      ],
    };

    it('should find a text match without embedding the example', async function () {
      const embedder = new HashingEmbedder();
      const checker = await SeedOverlapChecker.create(seed, embedder, 0.9);
      const embeddedForSeed = embedder.embedCalls;

      const overlap = await checker.find('why does the ELEVATION service answer 400 for my points request?');

      expect(overlap).toEqual({ seedId: 's1', by: 'text' });
      expect(embedder.embedCalls).toBe(embeddedForSeed);
    });

    it('should find a paraphrase above the similarity threshold and report the Seed set item', async function () {
      const checker = await SeedOverlapChecker.create(seed, new HashingEmbedder(), 0.8);

      const overlap = await checker.find('the elevation service answer 400 my points request why');

      expect(overlap).toMatchObject({ seedId: 's1', by: 'similarity' });
      expect(overlap?.similarity).toBeGreaterThanOrEqual(0.8);
    });

    it('should not report a question under the threshold, and respect the configured threshold', async function () {
      const question = 'elevation service points request';

      await expect((await SeedOverlapChecker.create(seed, new HashingEmbedder(), 0.95)).find(question)).resolves.toBeUndefined();
      await expect((await SeedOverlapChecker.create(seed, new HashingEmbedder(), 0.5)).find(question)).resolves.toMatchObject({
        seedId: 's1',
        by: 'similarity',
      });
      await expect(
        (await SeedOverlapChecker.create(seed, new HashingEmbedder(), 0.8)).find('how do I paginate the catalog records')
      ).resolves.toBeUndefined();
    });

    it('should report a question just under the threshold as a near miss, and not an overlap', async function () {
      const question = 'elevation service points request';
      const embedder = new HashingEmbedder();
      const [a, b] = await embedder.embedPassages([question, 'elevation points request returns 400']);
      const similarity = cosine(a as number[], b as number[]);

      const near = await (await SeedOverlapChecker.create(seed, new HashingEmbedder(), similarity + 0.02)).check(question);
      const far = await (await SeedOverlapChecker.create(seed, new HashingEmbedder(), similarity + 0.3)).check(question);
      const over = await (await SeedOverlapChecker.create(seed, new HashingEmbedder(), similarity - 0.01)).check(question);

      expect(near.overlap).toBeUndefined();
      expect(near.nearMiss?.seedId).toBe('s1');
      expect(near.nearMiss?.similarity).toBeCloseTo(similarity, 5);
      expect(far).toEqual({});
      expect(over.overlap).toMatchObject({ seedId: 's1', by: 'similarity' });
      expect(over.nearMiss).toBeUndefined();
    });

    it('should report nothing for an empty Seed set', async function () {
      const checker = await SeedOverlapChecker.create({ hash: 'h', entries: [] }, new HashingEmbedder(), 0.9);

      await expect(checker.find('anything at all in this question')).resolves.toBeUndefined();
    });
  });

  it('should compute the cosine similarity', function () {
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosine([0, 0], [1, 1])).toBe(0);
  });
});
