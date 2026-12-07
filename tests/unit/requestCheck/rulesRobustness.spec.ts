import { describe, expect, it } from 'vitest';
import { createRules } from './helpers';

const rules = createRules();
const SIZE = 100_000;
const BUDGET_MS = 2000;

function timed(text: string): number {
  const started = performance.now();
  rules.check(text);
  return performance.now() - started;
}

describe('rules robustness', () => {
  it.each([
    ['empty input', ''],
    ['whitespace', ' \n\t '],
    ['a lone number', '401'],
    ['a lone bracket host', '[X_URL]/'],
    ['a lone docs host', 'https://mapcolonies.github.io'],
    ['a lone OGC path', '<WFS_SERVICE_URL>/wfs?'],
    ['binary junk', '\u0000\u0001��?&='],
  ])('should not throw on %s', (_, text) => {
    expect(() => rules.check(text)).not.toThrow();
  });

  it.each([
    ['many query line breaks', 'http://x.example.com/wfs?\n    a=1&\n    '.repeat(SIZE / 40)],
    ['many ampersands and newlines', '&\n'.repeat(SIZE / 2)],
    ['many question marks and newlines', '?\n  '.repeat(SIZE / 4)],
    ['many docs host URLs', 'curl https://mapcolonies.github.io/developer-portal/docs/a/b/lookup/coordinates?lat=1\n'.repeat(SIZE / 90)],
    ['many docs host URLs with no path', 'https://a.github.io '.repeat(SIZE / 20)],
    ['many status codes', '401 403 '.repeat(SIZE / 8)],
    ['many keywords', 'unauthorized forbidden invalid token '.repeat(SIZE / 36)],
    ['many placeholder hosts', '<A_URL>/wfs?service=wfs&request=GetFeature&typeNames=a '.repeat(SIZE / 56)],
    ['many bracket hosts', '[A_URL]/x '.repeat(SIZE / 10)],
    ['an unclosed bracket and many URL words', `[${'URL'.repeat(SIZE / 3)}`],
    ['an unclosed bracket and many HOST words', `[a${'HOST'.repeat(SIZE / 4)}`],
    ['a long bracketed name', `[${'URL'.repeat(SIZE / 6)}]/x`],
    ['one very long OGC query', `<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&${'a=b&'.repeat(SIZE / 4)}`],
    ['a very long placeholder token', `<GEOCODING_URL>/lookup/coordinates?token=${'<'.repeat(SIZE)}`],
    [
      'one very long value',
      `<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=${'x'.repeat(SIZE - 100)}&bbox=${'1,'.repeat(100)}`,
    ],
  ])('should finish quickly on %s', (_, text) => {
    expect(timed(text)).toBeLessThan(BUDGET_MS);
  });

  it('should leave the message alone: nothing in a result echoes more than a short excerpt of a long value', () => {
    const long = 'x'.repeat(5000);
    const result = rules.check(`<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=a:b&count=${long}`);
    const text = JSON.stringify(result.problems);

    expect(text).not.toContain(long);
    expect(result.problems.map((problem) => problem.type)).toContain('bad_type');
  });
});
