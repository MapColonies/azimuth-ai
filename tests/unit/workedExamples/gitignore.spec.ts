import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/** The real Worked examples are support questions: the repository is public, so an accidental `git add` of the file must not take it. */
function isIgnored(file: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '--quiet', '--no-index', file], { cwd: process.cwd(), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('.gitignore guards of the Worked examples file', function () {
  it.each([
    'worked-examples.jsonl',
    'worked-examples.json',
    'my-worked-examples.jsonl',
    'worked_examples.ndjson',
    'workedexamples.jsonl',
    'Worked_Examples.json',
    'data/worked-example-1.json',
    'worked-examples.jsonl.bak',
    'tests/fixtures/worked-examples/real-worked-examples.jsonl',
  ])('should ignore %s', function (file) {
    expect(isIgnored(file)).toBe(true);
  });

  it('should not ignore the synthetic fixture, nor the code', function () {
    expect(isIgnored('tests/fixtures/worked-examples/synthetic-worked-examples.jsonl')).toBe(false);
    expect(isIgnored('src/workedExamples/parse.ts')).toBe(false);
    expect(isIgnored('tests/unit/workedExamples/parse.spec.ts')).toBe(false);
  });
});
