import { describe, expect, it } from 'vitest';
import { parseRequest } from '@src/requestCheck';
import { LINEAR_TIME_TEST_TIMEOUT_MS, measureGrowth } from '../../helpers/linearTime';
import { createChecker } from './helpers';

const checker = createChecker();
const SIZE = 100_000;

describe('robustness', () => {
  it.each([
    ['empty input', ''],
    ['whitespace', ' \n\t '],
    ['a lone curl', 'curl'],
    ['a lone curl with a quote', "curl '"],
    ['a lone brace', '{'],
    ['a lone angle bracket', '<'],
    ['binary junk', '\u0000\u0001��{[<'],
  ])('should not throw on %s', (_, text) => {
    expect(() => checker.check(text)).not.toThrow();
  });

  it.each([
    ['many unclosed opening tags', (size: number) => '<a> '.repeat(size / 4)],
    ['many opening braces', (size: number) => '{'.repeat(size)],
    ['many opening brackets', (size: number) => '['.repeat(size)],
    ['many angle brackets', (size: number) => '<'.repeat(size)],
    ['many quotes', (size: number) => '"'.repeat(size)],
    ['many curl words', (size: number) => 'curl '.repeat(size / 5)],
    ['one very long URL', (size: number) => `https://x.example.com/search/query?${'a=b&'.repeat(size / 4)}`],
    ['a quoted curl URL with a newline in it', (size: number) => `curl 'https://${'a'.repeat(size - 40)}#\nx'`],
    ['a bare URL with an unclosed brace and a newline', (size: number) => `https://${'a'.repeat(size / 2)}{\n${'b'.repeat(size / 2 - 20)}`],
    ['many JSON values written after an equals sign', (size: number) => 'x={"a":1} '.repeat(size / 10)],
    ['many JSON values inside one query string', (size: number) => `https://x.example.com/search/query?${'p={"a":1}&'.repeat(size / 10)}`],
    ['many unbalanced regions after equals signs', (size: number) => 'x={"a":1 '.repeat(size / 9)],
    ['many opening tags followed by closing tags far away', (size: number) => `${'<a>'.repeat(size / 6)}${'</b>'.repeat(size / 8)}`],
    ['many URLs with unclosed braces', (size: number) => 'http://x.example.com/a{ '.repeat(size / 24)],
    ['many docs links', (size: number) => 'https://a.github.io '.repeat(size / 20)],
    ['many URLs inside tag attributes', (size: number) => '<img src="https://x.example.com/a"> '.repeat(size / 36)],
    [
      'one very long body',
      (size: number) => `{"positions": [${'{"longitude": 1, "latitude": 2},'.repeat(size / 40)}{"longitude": 1, "latitude": 2}]}`,
    ],
  ])('should take linear time on %s', { timeout: LINEAR_TIME_TEST_TIMEOUT_MS }, (_, build) => {
    const { largeMs, boundMs } = measureGrowth((text) => checker.check(text), build, SIZE);

    expect(largeMs).toBeLessThan(boundMs);
  });

  it('should refuse to parse absurdly nested JSON instead of overflowing the stack', () => {
    const nested = `{"positions": ${'['.repeat(5000)}${']'.repeat(5000)}}`;
    const request = parseRequest(nested);

    expect(request).toMatchObject({ kind: 'request', shape: 'json' });
    expect(request.kind === 'request' ? request.body?.jsonError : undefined).toMatch(/nested deeper/);
    expect(checker.check(nested).problems).toMatchObject([{ type: 'invalid_json' }]);
  });
});
