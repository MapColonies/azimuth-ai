import { describe, expect, it } from 'vitest';
import { LINEAR_TIME_TEST_TIMEOUT_MS, measureGrowth } from '../../helpers/linearTime';
import { createRules } from './helpers';

const rules = createRules();
const SIZE = 100_000;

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
    ['many query line breaks', (size: number) => 'http://x.example.com/wfs?\n    a=1&\n    '.repeat(size / 40)],
    ['many ampersands and newlines', (size: number) => '&\n'.repeat(size / 2)],
    ['many question marks and newlines', (size: number) => '?\n  '.repeat(size / 4)],
    [
      'many docs host URLs',
      (size: number) => 'curl https://mapcolonies.github.io/developer-portal/docs/a/b/lookup/coordinates?lat=1\n'.repeat(size / 90),
    ],
    ['many docs host URLs with no path', (size: number) => 'https://a.github.io '.repeat(size / 20)],
    ['many status codes', (size: number) => '401 403 '.repeat(size / 8)],
    ['many keywords', (size: number) => 'unauthorized forbidden invalid token '.repeat(size / 36)],
    ['many placeholder hosts', (size: number) => '<A_URL>/wfs?service=wfs&request=GetFeature&typeNames=a '.repeat(size / 56)],
    ['many bracket hosts', (size: number) => '[A_URL]/x '.repeat(size / 10)],
    ['an unclosed bracket and many URL words', (size: number) => `[${'URL'.repeat(size / 3)}`],
    ['an unclosed bracket and many HOST words', (size: number) => `[a${'HOST'.repeat(size / 4)}`],
    ['a long bracketed name', (size: number) => `[${'URL'.repeat(size / 6)}]/x`],
    ['one very long OGC query', (size: number) => `<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&${'a=b&'.repeat(size / 4)}`],
    ['a very long placeholder token', (size: number) => `<GEOCODING_URL>/lookup/coordinates?token=${'<'.repeat(size)}`],
    [
      'one very long value',
      (size: number) =>
        `<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=${'x'.repeat(size - 100)}&bbox=${'1,'.repeat(100)}`,
    ],
  ])('should take linear time on %s', { timeout: LINEAR_TIME_TEST_TIMEOUT_MS }, (_, build) => {
    const { largeMs, boundMs } = measureGrowth((text) => rules.check(text), build, SIZE);

    expect(largeMs).toBeLessThan(boundMs);
  });

  it('should leave the message alone: nothing in a result echoes more than a short excerpt of a long value', () => {
    const long = 'x'.repeat(5000);
    const result = rules.check(`<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=a:b&count=${long}`);
    const text = JSON.stringify(result.problems);

    expect(text).not.toContain(long);
    expect(result.problems.map((problem) => problem.type)).toContain('bad_type');
  });
});
