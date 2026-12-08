import { describe, expect, it } from 'vitest';
import { parseWorkedExamples, WorkedExamplesFormatError } from '@src/workedExamples/parse';
import { loadFixtureWorkedExamples } from '../../helpers/fakes';

const HEADER = '{"format":"azimuth-worked-examples","schemaVersion":1}';
const PORTAL = 'https://portal.test/developer-portal';

function example(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ex-1',
    question: 'Why is my request rejected?',
    verifiedFix: 'Send the token in the query.',
    linkedPage: '/docs/a/b',
    reviewed: true,
    reviewer: 'A Reviewer',
    reviewedAt: '2026-10-29',
    ...overrides,
  };
}

function jsonl(...entries: Record<string, unknown>[]): string {
  return [HEADER, ...entries.map((entry) => JSON.stringify(entry))].join('\n');
}

describe('worked examples format', function () {
  it('should read the synthetic fixture: its examples, and a rejection for each malformed or repeated entry', function () {
    const parsed = parseWorkedExamples(loadFixtureWorkedExamples(), { portalUrl: PORTAL });

    expect(parsed.examples.map((entry) => entry.id)).toEqual([
      'synthetic-dem-positions',
      'synthetic-catalog-bbox',
      'synthetic-unreviewed',
      'synthetic-credential',
      'synthetic-unknown-page',
      'synthetic-unknown-anchor',
    ]);
    expect(parsed.rejected).toEqual([
      expect.objectContaining({ id: 'synthetic-invalid', reason: 'invalid_format', detail: '"verifiedFix" must be a non-empty string' }),
      expect.objectContaining({ id: 'synthetic-dem-positions', reason: 'duplicate_id' }),
    ]);
  });

  it('should reduce linkedPage to a Corpus path and an anchor, also for a full portal URL', function () {
    const parsed = parseWorkedExamples(
      jsonl(
        example({ id: 'a', linkedPage: '/docs/a/b#some-heading' }),
        example({ id: 'b', linkedPage: `${PORTAL}/docs/a/b/#other%20heading` }),
        example({ id: 'c', linkedPage: 'docs/a/b' })
      ),
      { portalUrl: PORTAL }
    );

    expect(parsed.examples.map(({ linkedPath, linkedAnchor }) => ({ linkedPath, linkedAnchor }))).toEqual([
      { linkedPath: '/docs/a/b', linkedAnchor: 'some-heading' },
      { linkedPath: '/docs/a/b', linkedAnchor: 'other heading' },
      { linkedPath: '/docs/a/b', linkedAnchor: undefined },
    ]);
  });

  it('should read the same examples from one JSON document', function () {
    const document = JSON.stringify({ format: 'azimuth-worked-examples', schemaVersion: 1, examples: [example({ id: 'a' }), example({ id: 'b' })] });

    expect(parseWorkedExamples(document).examples.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('should accept an unreviewed example without a reviewer, and tags', function () {
    const parsed = parseWorkedExamples(
      jsonl(example({ id: 'a', reviewed: false, reviewer: undefined, reviewedAt: undefined }), example({ id: 'b', tags: ['auth', 'wmts'] }))
    );

    expect(parsed.rejected).toEqual([]);
    expect(parsed.examples[0]).toMatchObject({ id: 'a', reviewed: false });
    expect(parsed.examples[1]?.tags).toEqual(['auth', 'wmts']);
  });

  it.each([
    ['an empty file', ''],
    ['a file without the header', JSON.stringify(example())],
    ['a header of another format', '{"format":"something-else","schemaVersion":1}'],
    ['a first line that is not JSON', 'not json'],
  ])('should refuse %s as a whole', function (_name, text) {
    expect(() => parseWorkedExamples(text)).toThrow(WorkedExamplesFormatError);
  });

  it('should refuse a schemaVersion it does not read, loudly', function () {
    expect(() => parseWorkedExamples('{"format":"azimuth-worked-examples","schemaVersion":2}')).toThrow(
      /unsupported Worked examples schemaVersion 2/
    );
  });

  it.each([
    ['a missing question', { question: undefined }, '"question" must be a non-empty string'],
    ['a blank fix', { verifiedFix: '  ' }, '"verifiedFix" must be a non-empty string'],
    ['a missing linked page', { linkedPage: undefined }, '"linkedPage" must be a Corpus page path'],
    ['a reviewed flag that is not a boolean', { reviewed: 'yes' }, '"reviewed" must be true or false'],
    ['a reviewed example without a reviewer', { reviewer: undefined }, 'a reviewed example needs "reviewer" and "reviewedAt"'],
    ['a reviewed example without a date', { reviewedAt: undefined }, 'a reviewed example needs "reviewer" and "reviewedAt"'],
    ['a date that is none', { reviewedAt: 'last week' }, '"reviewedAt" must be an ISO-8601 date'],
    ['an impossible date', { reviewedAt: '2026-13-45' }, '"reviewedAt" must be an ISO-8601 date'],
    ['an unknown field', { answer: 'x' }, '1 unknown field(s)'],
    ['tags that are not strings', { tags: [1] }, '"tags" must be an array'],
    ['a fix that is too long', { verifiedFix: 'x'.repeat(8001) }, 'longer than 8000 characters'],
    ['an id that is unsafe to log', { id: 'a b\nc' }, '"id" must be a string of letters'],
  ])('should reject an example with %s', function (_name, overrides, detail) {
    const parsed = parseWorkedExamples(jsonl(example(overrides)));

    expect(parsed.examples).toEqual([]);
    expect(parsed.rejected).toHaveLength(1);
    expect(parsed.rejected[0]).toMatchObject({ reason: 'invalid_format', line: 2 });
    expect(parsed.rejected[0]?.detail).toContain(detail);
  });

  it('should keep the other examples when one line is not JSON or not an object, and name the line', function () {
    const parsed = parseWorkedExamples(
      [HEADER, JSON.stringify(example({ id: 'a' })), '{broken', '[1]', JSON.stringify(example({ id: 'b' }))].join('\n')
    );

    expect(parsed.examples.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(parsed.rejected).toEqual([
      { line: 3, reason: 'invalid_format', detail: 'the line is not valid JSON' },
      { line: 4, reason: 'invalid_format', detail: 'the entry is not a JSON object' },
    ]);
  });

  it('should not name the keys of an unknown field, which may be text of a mangled line', function () {
    const key = 'a key that is really a sentence of the question';
    const parsed = parseWorkedExamples(jsonl(example({ [key]: 'x' })));

    expect(parsed.rejected[0]?.detail).toContain('1 unknown field(s)');
    expect(JSON.stringify(parsed.rejected)).not.toContain('sentence');
  });

  it('should never quote the text of an example in a rejection', function () {
    const secret = 'a question nobody may read in the logs';
    const parsed = parseWorkedExamples(jsonl(example({ question: secret, verifiedFix: undefined, extra: secret })));

    expect(JSON.stringify(parsed.rejected)).not.toContain(secret);
  });
});
