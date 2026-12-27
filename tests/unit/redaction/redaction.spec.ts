import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openQuotedValueStart, redactCredentials, REDACTION_MARKER } from '@src/redaction';
import { FAKE_JWT, NEGATIVE_CASES, POSITIVE_CASES, type CredentialForm } from './fixtures';

const REQUIRED_FORMS: CredentialForm[] = [
  'query-token',
  'ampersand-token',
  'ogc-kvp-token',
  'form-body-token',
  'json-body-token',
  'api-key-header-curl',
  'api-key-header-raw',
  'api-key-header-js',
  'cesium-query-parameters',
  'bearer',
  'jwt',
  'url-encoded',
  'userinfo',
  'curl-basic-auth',
  'authorization-basic',
  'known-secret',
];

describe('redactCredentials fixture', () => {
  it('should have at least one positive case for every credential form', () => {
    const covered = new Set(POSITIVE_CASES.map((fixture) => fixture.form));

    expect(REQUIRED_FORMS.filter((form) => !covered.has(form))).toEqual([]);
  });

  describe('credentials are removed', () => {
    it.each(POSITIVE_CASES)('should remove the credential, $form: $name', ({ input, expected, kinds, placeholders }) => {
      const result = redactCredentials(input);

      expect(result.text).toBe(expected);
      expect(Object.fromEntries(result.redactions.map(({ kind, count }) => [kind, count]))).toEqual(kinds);
      expect(result.placeholderCredentials).toEqual(placeholders ?? []);
    });

    it.each(POSITIVE_CASES)('should not leave the fake value behind: $name', ({ input, expected }) => {
      const left = redactCredentials(input).text;

      // the expected text keeps only syntax and non-credential values; nothing of the original value may survive
      expect(left).toBe(expected);
      expect(left).not.toContain('a1b2c3d4e5f60718293a4b5c6d7e8f90');
      expect(left).not.toContain('Xy7Qp2Lm9Vt4Rk8Ws3Nd6Hb1Jc5Fg0Za');
      expect(left).not.toContain(FAKE_JWT.slice(0, 40) + '.');
    });

    it.each(POSITIVE_CASES)('should be idempotent: $name', ({ input }) => {
      const once = redactCredentials(input);
      const twice = redactCredentials(once.text);

      expect(twice.text).toBe(once.text);
      expect(twice.redactions).toEqual([]);
    });
  });

  describe('everything else is kept', () => {
    it.each(NEGATIVE_CASES)('should keep the text as it is: $name', ({ input, placeholders }) => {
      const result = redactCredentials(input);

      expect(result.text).toBe(input);
      expect(result.redactions).toEqual([]);
      expect(result.placeholderCredentials).toEqual(placeholders ?? []);
    });
  });
});

describe('redactCredentials', () => {
  it('should return the input untouched when there is nothing to remove', () => {
    expect(redactCredentials('')).toEqual({ text: '', redactions: [], placeholderCredentials: [] });
    expect(redactCredentials('How do I get the elevation of a point?')).toEqual({
      text: 'How do I get the elevation of a point?',
      redactions: [],
      placeholderCredentials: [],
    });
  });

  it('should count by kind, sorted by kind', () => {
    const result = redactCredentials(`curl -H 'x-api-key: abc123def' '<SERVICE_URL>/wms?token=abc123def&token=zzz999yyy'`);

    expect(result.redactions).toEqual([
      { kind: 'api-key', count: 1 },
      { kind: 'token-param', count: 2 },
    ]);
  });

  it('should list each placeholder once, in order of first appearance', () => {
    const result = redactCredentials(`a?token=<TOKEN>&b -H 'x-api-key: YOUR_TOKEN' c?token=<TOKEN> d?token=[TOKEN]`);

    expect(result.placeholderCredentials).toEqual(['<TOKEN>', 'YOUR_TOKEN', '[TOKEN]']);
  });

  it('should only ever introduce the redaction marker', () => {
    const input = `x-api-key: abc123def456\n?token=abc123def456\n{"token":"abc123def456"}`;

    expect(redactCredentials(input).text.replaceAll(REDACTION_MARKER, '')).toBe(`x-api-key: \n?token=\n{"token":""}`);
  });

  it('should handle a multi-line conversation with a pasted request in the middle', () => {
    const input = [
      'Why do I get 401 from this?',
      '',
      '```bash',
      `curl -H 'x-api-key: Xy7Qp2Lm9Vt4Rk8Ws3Nd6Hb1Jc5Fg0Za' 'http://10.28.11.125:8080/wms?layers=orthophoto&token=a1b2c3d4e5f60718293a4b5c6d7e8f90'`,
      '```',
      'I think the token is fine.',
    ].join('\n');

    expect(redactCredentials(input).text).toBe(
      [
        'Why do I get 401 from this?',
        '',
        '```bash',
        `curl -H 'x-api-key: <REDACTED>' 'http://10.28.11.125:8080/wms?layers=orthophoto&token=<REDACTED>'`,
        '```',
        'I think the token is fine.',
      ].join('\n')
    );
  });
});

describe('redactCredentials on the real Corpus', () => {
  const corpusPath = process.env.AZIMUTH_CORPUS_FIXTURE;
  const blocks: string[] = [];

  if (corpusPath !== undefined) {
    const corpus = JSON.parse(readFileSync(corpusPath, 'utf8')) as {
      pages: { sections: { blocks: ({ type: 'text'; text: string } | { type: 'code'; code: string })[] }[] }[];
    };
    for (const page of corpus.pages) {
      for (const section of page.sections) {
        for (const block of section.blocks) {
          blocks.push(block.type === 'code' ? block.code : block.text);
        }
      }
    }
  }

  it.skipIf(corpusPath === undefined)('should leave the docs unchanged: they teach placeholders, not credentials', () => {
    const changed = blocks.filter((block) => redactCredentials(block).text !== block);

    expect(blocks.length).toBeGreaterThan(0);
    expect(changed).toEqual([]);
  });
});

describe('redactCredentials properties', () => {
  // a small seeded generator keeps the run reproducible
  const random = (seed: number): (() => number) => {
    let state = seed;
    return () => {
      state = (state * 1664525 + 1013904223) % 4294967296;
      return state / 4294967296;
    };
  };
  const JUNK = [
    ' ',
    '\n',
    '"',
    "'",
    '`',
    '\\"',
    '%3D',
    '%26',
    '=',
    ':',
    '&',
    '?',
    '{',
    '}',
    '(',
    ')',
    '<',
    '>',
    '[',
    ']',
    ',',
    ';',
    '@',
    '://',
    'token',
    'x-api-key',
    'Bearer ',
    'Authorization: ',
    'eyJ',
    '.',
    '-',
    '_',
    '$',
  ];

  it('should be idempotent and stable on random mixes of fixture inputs and syntax noise', () => {
    const next = random(12495);
    const pieces = [...POSITIVE_CASES.map((fixture) => fixture.input), ...NEGATIVE_CASES.map((fixture) => fixture.input), ...JUNK];

    for (let run = 0; run < 300; run++) {
      const input = Array.from({ length: 2 + Math.floor(next() * 8) }, () => pieces[Math.floor(next() * pieces.length)]).join(
        next() < 0.5 ? ' ' : ''
      );
      const once = redactCredentials(input);
      const twice = redactCredentials(once.text);

      expect(twice.text).toBe(once.text);
      expect(twice.redactions).toEqual([]);
    }
  });

  it('should never leave a fake credential behind when it is mixed with noise', () => {
    const next = random(8821);
    const secrets = POSITIVE_CASES.filter((fixture) => fixture.placeholders === undefined);

    for (let run = 0; run < 200; run++) {
      const fixture = secrets[Math.floor(next() * secrets.length)]!;
      const noise = JUNK[Math.floor(next() * JUNK.length)];
      const result = redactCredentials(`${noise}${fixture.input}${noise}`);

      expect(result.text).not.toContain('a1b2c3d4e5f60718293a4b5c6d7e8f90');
      expect(result.text).not.toContain('Xy7Qp2Lm9Vt4Rk8Ws3Nd6Hb1Jc5Fg0Za');
    }
  });
});

// Known gaps (the documented limits of `redactCredentials`): these forms reach the LLM, the grading log and the history. Each is an
// `it.fails` so it turns red, and must become a plain `it`, once the removal learns it.
describe('redactCredentials known gaps', () => {
  const SECRET = 'Q7r2Lm9Vt4Rk8Ws3Nd6H';

  it.fails.each([
    ['an English sentence', `My API key is ${SECRET}, why is the layer empty?`],
    ['a Hebrew sentence', `המפתח שלי הוא ${SECRET} והשכבה ריקה`],
    ['a flag with a space', `curl --token ${SECRET} https://dem.example.test/points`],
    ['HTTPie basic auth', `http -a alice:${SECRET} https://dem.example.test/points`],
    ['an XML element', `<GetCapabilities><token>${SECRET}</token></GetCapabilities>`],
    ['a plural JSON key with an array', `{"tokens": ["${SECRET}"]}`],
    ['a header with its value on the next line', `x-api-key:\n${SECRET}`],
  ])('should remove a credential in %s', (_name, input) => {
    expect(redactCredentials(input).text).not.toContain(SECRET);
  });
});

describe('openQuotedValueStart', () => {
  it.each([
    ['a key and value pair', `Set "password": "your`, `"your`],
    ['a pair after a double-encoded separator', 'filter=password%253a%22your', '%22your'],
    ['a call argument', `call setRequestHeader('x-api-key', 'your`, `'your`],
    ['a concatenated literal', `build '?token=' + 'your`, `'your`],
    ['a name and value pair', `{"name": "x-api-key", "value": "your`, `"your`],
  ])('should find the open value of %s', (_name, text, value) => {
    expect(openQuotedValueStart(text)).toBe(text.length - value.length);
  });

  it.each([
    ['a closed value', `Set "password": "your password here" and go`],
    ['a quote that is no value', `In the users' script, call it`],
    ['a pair with no quote', 'password: your'],
  ])('should find nothing in %s', (_name, text) => {
    expect(openQuotedValueStart(text)).toBeUndefined();
  });
});
