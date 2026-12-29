import { describe, expect, it } from 'vitest';
import { formatRetrievalReport, runRetrievalEval, type RetrievalSearch } from '@src/eval/retrievalEval';
import { parseSeedSet } from '@src/eval/seedSet';

const items = parseSeedSet(
  [
    { id: 'a', question: 'alpha question', language: 'en', kind: 'how_to', expectedPages: ['/docs/alpha'], answerPoints: [] },
    { id: 'b', question: 'beta question', language: 'en', kind: 'failing_request', expectedPages: ['/docs/beta'], answerPoints: [] },
    { id: 'c', question: 'gamma', language: 'he', kind: 'how_to', expectedPages: ['/docs/gamma'], answerPoints: [], searchQueryEn: 'gamma english' },
    { id: 'd', question: 'delta', language: 'he', kind: 'how_to', expectedPages: ['/docs/delta'], answerPoints: [] },
  ]
    .map((item) => JSON.stringify(item))
    .join('\n')
);

/** A scripted ranking per query; the osm path outranks beta unless the weights push it down. */
const search: RetrievalSearch = async (query, weights) => {
  const downranked = weights?.some((entry) => entry.prefix === '/docs/osm') === true;
  const rankings: Record<string, string[]> = {
    'alpha question': ['/docs/alpha', '/docs/alpha', '/docs/other'],
    'beta question': downranked ? ['/docs/beta'] : ['/docs/osm/1', '/docs/osm/2', '/docs/osm/3', '/docs/osm/4', '/docs/osm/5', '/docs/beta'],
    'gamma english': ['/docs/x', '/docs/gamma'],
  };
  const similarities: Record<string, number> = { 'alpha question': 0.6, 'beta question': 0.2, 'gamma english': 0.5 };
  return Promise.resolve({ chunks: (rankings[query] ?? []).map((path) => ({ path })), bestSimilarity: similarities[query] });
};

describe('retrieval eval', () => {
  it('should count a hit within the first 5 distinct pages and report groups separately', async () => {
    const report = await runRetrievalEval(items, search, { servedChunks: 3, variants: [{ name: 'baseline' }], corpusVersion: 'v1' });
    const [variant] = report.variants;

    expect(variant?.overall).toEqual({ items: 3, hits: 2, rate: 2 / 3 });
    expect(variant?.byQuery.question).toEqual({ items: 2, hits: 1, rate: 0.5 });
    expect(variant?.byQuery.searchQueryEn).toEqual({ items: 1, hits: 1, rate: 1 });
    expect(variant?.skipped).toEqual([{ id: 'd', reason: 'not English and no searchQueryEn' }]);
    expect(variant?.results.find((result) => result.id === 'b')).toMatchObject({ hit: false, rank: 6, servedHit: false });
    expect(variant?.results.find((result) => result.id === 'a')).toMatchObject({ hit: true, rank: 1, topPages: ['/docs/alpha', '/docs/other'] });
    expect(variant?.verdict).toBe('FAIL');
  });

  it('should keep not_covered items out of hit@k and report how many fall under the relevance floor', async () => {
    const withNotCovered = [
      ...items,
      ...parseSeedSet(
        [
          { id: 'e', question: 'epsilon', language: 'en', kind: 'how_to', expected: 'not_covered', answerPoints: [] },
          { id: 'f', question: 'phi', language: 'en', kind: 'failing_request', expected: 'not_covered', answerPoints: [] },
          { id: 'g', question: 'eta', language: 'he', kind: 'how_to', expected: 'not_covered', answerPoints: [] },
        ]
          .map((item) => JSON.stringify(item))
          .join('\n')
      ),
    ];
    const scripted: RetrievalSearch = async (query, weights, variant) =>
      query === 'epsilon' || query === 'phi'
        ? Promise.resolve({ chunks: [{ path: '/docs/alpha' }], bestSimilarity: query === 'epsilon' ? 0.1 : 0.5 })
        : search(query, weights, variant);

    const report = await runRetrievalEval(withNotCovered, scripted, { servedChunks: 3, relevanceFloor: 0.3, variants: [{ name: 'baseline' }] });
    const [variant] = report.variants;

    expect(variant?.overall).toEqual({ items: 3, hits: 2, rate: 2 / 3 });
    expect(variant?.results.map((result) => result.id)).not.toContain('e');
    expect(variant?.notCovered).toEqual({
      items: 2,
      belowFloor: 1,
      rate: 0.5,
      results: [
        { id: 'e', belowFloor: true },
        { id: 'f', belowFloor: false },
      ],
    });
    expect(variant?.skipped.map((entry) => entry.id)).toEqual(['d', 'g']);

    const text = formatRetrievalReport(report);

    expect(text).toContain('not_covered items under the relevance floor (refused without an LLM call):   1/2   50.0%');
    expect(text).toContain('not_covered items over the floor (the LLM decides): f');
  });

  it('should leave the not_covered rate unmeasured without a relevance floor', async () => {
    const [notCovered] = parseSeedSet(
      JSON.stringify({ id: 'e', question: 'epsilon', language: 'en', kind: 'how_to', expected: 'not_covered', answerPoints: [] })
    );
    const report = await runRetrievalEval([notCovered!], search, { servedChunks: 3, variants: [{ name: 'baseline' }] });

    expect(report.variants[0]?.notCovered).toEqual({ items: 1, belowFloor: 0, rate: undefined, results: [{ id: 'e', belowFloor: false }] });
  });

  it('should give no PASS/FAIL to a k other than 5', async () => {
    const report = await runRetrievalEval(items, search, { k: 10, servedChunks: 3, variants: [{ name: 'baseline' }] });
    const text = formatRetrievalReport(report);

    expect(report.variants[0]?.verdict).toBe('NO_DATA');
    expect(text).toContain('no pass mark');
    expect(text).not.toMatch(/PASS|FAIL/);
  });

  it('should compare a path weights override with the baseline', async () => {
    const report = await runRetrievalEval(items, search, {
      servedChunks: 3,
      variants: [
        { name: 'baseline', pathWeights: [] },
        { name: 'compare', pathWeights: [{ prefix: '/docs/osm', weight: 0.5 }] },
      ],
    });

    expect(report.variants.map((variant) => variant.overall.hits)).toEqual([2, 3]);
    expect(report.variants[1]?.verdict).toBe('PASS');

    const text = formatRetrievalReport(report);

    expect(text).toContain('/docs/osm x0.5');
    expect(text).toContain('no path weights');
    expect(text).toContain('"compare" vs "baseline": +33.3 percentage points');
    expect(text).toContain('not measurable (1): d');
  });

  it('should list the items under the relevance floor, which the answer path refuses without an LLM call', async () => {
    const report = await runRetrievalEval(items, search, {
      servedChunks: 3,
      relevanceFloor: 0.55,
      variants: [{ name: 'baseline', pathWeights: [{ prefix: '/docs/osm', weight: 0.5 }] }],
    });

    // alpha 0.6 is above the floor, beta 0.2 and gamma 0.5 are under it; both of those are hits
    expect(report.variants[0]?.belowFloor).toEqual({ items: ['b', 'c'], hits: 2 });
    expect(formatRetrievalReport(report)).toContain('under the relevance floor (2, 2 of them hits)');
  });

  describe('with and without Worked examples', () => {
    /** The example chunk of the delta item ranks first when examples are searched; alpha is found by its page either way. */
    function examplesSearch(effect: 'helps' | 'hurts'): RetrievalSearch {
      // eslint-disable-next-line @typescript-eslint/require-await -- a scripted search without awaits
      return async (query, _weights, variant) => {
        const searched = variant?.workedExamples !== false;
        const rankings: Record<string, string[]> = {
          'alpha question': ['/docs/alpha'],
          'beta question':
            searched && effect === 'helps'
              ? ['/docs/beta']
              : ['/docs/osm/1', '/docs/osm/2', '/docs/osm/3', '/docs/osm/4', '/docs/osm/5', '/docs/beta'],
          'gamma english': searched && effect === 'hurts' ? ['/docs/noise'] : ['/docs/gamma'],
        };
        return { chunks: (rankings[query] ?? []).map((path) => ({ path })), bestSimilarity: 0.7 };
      };
    }

    const variants = [{ name: 'with Worked examples' }, { name: 'without Worked examples', workedExamples: false }];

    it('should pass the switch to the search and report whether each variant searched the examples', async () => {
      const seen: (boolean | undefined)[] = [];
      const recording: RetrievalSearch = async (query, weights, variant) => {
        seen.push(variant?.workedExamples);
        return examplesSearch('helps')(query, weights, variant);
      };

      const report = await runRetrievalEval(items.slice(0, 1), recording, { servedChunks: 3, variants });

      expect(seen).toEqual([undefined, false]);
      expect(report.variants.map((variant) => variant.workedExamples)).toEqual([true, false]);
    });

    it('should say that the examples do not lower hit@5 when they help, and show the difference', async () => {
      const report = await runRetrievalEval(items, examplesSearch('helps'), { servedChunks: 3, variants });

      expect(report.variants.map((variant) => variant.overall.hits)).toEqual([3, 2]);

      const text = formatRetrievalReport(report);

      expect(text).toContain('configured path weights, with Worked examples');
      expect(text).toContain('configured path weights, without Worked examples');
      expect(text).toContain('Worked examples do not lower hit@5 (+33.3 percentage points)');
    });

    it('should warn when the examples lower hit@5', async () => {
      const report = await runRetrievalEval(items, examplesSearch('hurts'), { servedChunks: 3, variants });

      expect(report.variants.map((variant) => variant.overall.hits)).toEqual([1, 2]);
      expect(formatRetrievalReport(report)).toContain('Worked examples LOWER hit@5 by 33.3 percentage points');
    });

    it('should not add that verdict to two variants that search alike', async () => {
      const report = await runRetrievalEval(items, examplesSearch('helps'), {
        servedChunks: 3,
        variants: [{ name: 'a' }, { name: 'b', pathWeights: [] }],
      });

      expect(formatRetrievalReport(report)).not.toMatch(/Worked examples (LOWER|do not lower)/);
    });
  });

  it('should report no data when nothing is measurable', async () => {
    const report = await runRetrievalEval(items.slice(3), search, { servedChunks: 3, variants: [{ name: 'baseline' }] });

    expect(report.variants[0]?.verdict).toBe('NO_DATA');
    expect(report.variants[0]?.overall.rate).toBeUndefined();
  });
});
