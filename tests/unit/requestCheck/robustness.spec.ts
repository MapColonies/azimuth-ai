import { describe, expect, it } from 'vitest';
import { parseRequest } from '@src/requestCheck';
import { createChecker } from './helpers';

const checker = createChecker();
const SIZE = 100_000;
const BUDGET_MS = 2000;

function timed(text: string): number {
  const started = performance.now();
  checker.check(text);
  return performance.now() - started;
}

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
    ['many unclosed opening tags', '<a> '.repeat(SIZE / 4)],
    ['many opening braces', '{'.repeat(SIZE)],
    ['many opening brackets', '['.repeat(SIZE)],
    ['many angle brackets', '<'.repeat(SIZE)],
    ['many quotes', '"'.repeat(SIZE)],
    ['many curl words', 'curl '.repeat(SIZE / 5)],
    ['one very long URL', `https://x.example.com/search/query?${'a=b&'.repeat(SIZE / 4)}`],
    ['a quoted curl URL with a newline in it', `curl 'https://${'a'.repeat(SIZE - 40)}#\nx'`],
    ['a bare URL with an unclosed brace and a newline', `https://${'a'.repeat(SIZE / 2)}{\n${'b'.repeat(SIZE / 2 - 20)}`],
    ['many JSON values written after an equals sign', 'x={"a":1} '.repeat(SIZE / 10)],
    ['many JSON values inside one query string', `https://x.example.com/search/query?${'p={"a":1}&'.repeat(SIZE / 10)}`],
    ['many unbalanced regions after equals signs', 'x={"a":1 '.repeat(SIZE / 9)],
    ['many opening tags followed by closing tags far away', `${'<a>'.repeat(SIZE / 6)}${'</b>'.repeat(SIZE / 8)}`],
    ['many URLs with unclosed braces', 'http://x.example.com/a{ '.repeat(SIZE / 24)],
    ['one very long body', `{"positions": [${'{"longitude": 1, "latitude": 2},'.repeat(SIZE / 40)}{"longitude": 1, "latitude": 2}]}`],
  ])('should finish quickly on %s', (_, text) => {
    expect(timed(text)).toBeLessThan(BUDGET_MS);
  });

  it('should refuse to parse absurdly nested JSON instead of overflowing the stack', () => {
    const nested = `{"positions": ${'['.repeat(5000)}${']'.repeat(5000)}}`;
    const request = parseRequest(nested);

    expect(request).toMatchObject({ kind: 'request', shape: 'json' });
    expect(request.kind === 'request' ? request.body?.jsonError : undefined).toMatch(/nested deeper/);
    expect(checker.check(nested).problems).toMatchObject([{ type: 'invalid_json' }]);
  });
});
