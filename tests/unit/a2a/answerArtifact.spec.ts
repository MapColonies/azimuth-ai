import { describe, it, expect } from 'vitest';
import { finalAnswerArtifact, withCitationLinks } from '@src/a2a/answerArtifact';
import type { Source } from '@src/retrieval/sources';

const RASTER: Source = { id: 1, title: 'Raster catalog', section: 'Bounding box', url: 'https://portal.test/docs/raster#bbox', kind: 'page' };
const DEM: Source = { id: 2, title: 'DEM [beta]', url: 'https://portal.test/docs/dem (v2)', kind: 'openapi' };

describe('withCitationLinks', () => {
  it('should turn each cited [n] into a link and list the cited sources under the answer', () => {
    const text = withCitationLinks('Use the bbox field [1]. The DEM service has heights [2][1].\n', [RASTER, DEM]);

    expect(text).toBe(
      'Use the bbox field [[1]](https://portal.test/docs/raster#bbox). The DEM service has heights ' +
        '[[2]](https://portal.test/docs/dem%20%28v2%29)[[1]](https://portal.test/docs/raster#bbox).\n\n' +
        'Sources:\n1. [Raster catalog > Bounding box](https://portal.test/docs/raster#bbox)\n2. [DEM \\[beta\\]](https://portal.test/docs/dem%20%28v2%29)'
    );
  });

  it('should leave markers of sources that were not cited, and code, as they are', () => {
    const text = withCitationLinks('See [1] and [3].\n\n```json\n{"bbox": [1]}\n```\nand `arr[1]`', [RASTER]);

    expect(text).toContain('See [[1]](https://portal.test/docs/raster#bbox) and [3].');
    expect(text).toContain('```json\n{"bbox": [1]}\n```');
    expect(text).toContain('`arr[1]`');
  });

  it('should not touch a marker that is already a link', () => {
    expect(withCitationLinks('Done [1](https://x.test).', [RASTER])).toMatch(/^Done \[1\]\(https:\/\/x\.test\)\./);
  });

  it('should return the text unchanged when nothing is cited', () => {
    expect(withCitationLinks('Not covered by the docs [1].', [])).toBe('Not covered by the docs [1].');
  });
});

describe('finalAnswerArtifact', () => {
  it('should hold the Markdown answer and a data part with the citations, the outcome and the Suggested request', () => {
    const suggestedRequest = { code: 'curl "https://<HOST>/x?token=<TOKEN>"', language: 'bash', checked: true, specId: 'raster-openapi' };
    const artifact = finalAnswerArtifact('Answer [1].', {
      conversationId: 'c',
      messageId: 'm',
      citations: [RASTER],
      outcome: 'answered',
      suggestedRequest,
    });

    expect(artifact.artifactId).toBe('answer');
    expect(artifact.parts.map((part) => [part.content?.$case, part.mediaType])).toEqual([
      ['text', 'text/markdown'],
      ['data', 'application/json'],
    ]);
    expect(artifact.parts[1]?.content?.value).toEqual({
      conversationId: 'c',
      messageId: 'm',
      outcome: 'answered',
      citations: [RASTER],
      suggestedRequest,
    });
  });

  it('should leave out the Suggested request when there is none', () => {
    const artifact = finalAnswerArtifact('Not covered.', { conversationId: 'c', messageId: 'm', citations: [], outcome: 'not_covered' });

    expect(artifact.parts[0]?.content?.value).toBe('Not covered.');
    expect(artifact.parts[1]?.content?.value).not.toHaveProperty('suggestedRequest');
  });
});
