import { describe, expect, it } from 'vitest';
import { redactCredentials } from '@src/redaction';
import { LINEAR_TIME_TEST_TIMEOUT_MS, measureGrowth } from '../../helpers/linearTime';
import { FAKE_JWT } from './fixtures';

const SIZE = 200 * 1024;

const repeat = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** Inputs built to make a backtracking pattern, or a scan that restarts at every character, take quadratic or exponential time. */
const ADVERSARIAL: Record<string, (size: number) => string> = {
  'one long unquoted value': (size) => `?token=${'a1'.repeat(size / 2)}`,
  'one long unterminated quoted value': (size) => `{"token": "${'a'.repeat(size)}`,
  'many unterminated quoted values': (size) => repeat(`{"token": "a`, size),
  'many open quotes of every kind': (size) => repeat(`token='a token="b token=\`c `, size),
  'many empty keys and separators': (size) => repeat(`token=&token:=token = `, size),
  'long identifier before a key': (size) => `${'a-'.repeat(size / 2)}token=x`,
  'a repeated key prefix': (size) => repeat(`x-`, size),
  'a repeated key name': (size) => repeat(`token`, size),
  'a repeated header with a space': (size) => repeat(`x-api-key: `, size),
  'a repeated Authorization header': (size) => repeat(`Authorization: Bearer `, size),
  'a repeated Bearer': (size) => repeat(`Bearer `, size),
  'a repeated Authorization with no value': (size) => repeat(`Authorization:\n`, size),
  'long JWT head without a dot': (size) => `eyJ${'a'.repeat(size)}`,
  'many JWT heads': (size) => repeat(`eyJaaaaaaaa.`, size),
  'many JWT-looking dotted segments': (size) => `eyJ${repeat(`aaaaaa.`, size)}`,
  'a long scheme-like run': (size) => `${'a.'.repeat(size / 2)}://x`,
  'many userinfo candidates': (size) => repeat(`http://a:b`, size),
  'a long userinfo password': (size) => `https://user:${'p'.repeat(size)}`,
  'a repeated at and colon': (size) => repeat(`a:b@`, size),
  'repeated percent escapes': (size) => repeat(`%3D%26%25%22`, size),
  'a repeated encoded key': (size) => repeat(`%26token%3Da`, size),
  'repeated angle brackets': (size) => `token=${'<'.repeat(size)}`,
  'repeated opening braces and calls': (size) => `token=${'{'.repeat(size / 2)}${'$('.repeat(size / 4)}`,
  'a long call-like value': (size) => `token=${'a'.repeat(size)}(`,
  'repeated backslashes and quotes': (size) => repeat(`\\"'`, size),
  'repeated call pairs': (size) => repeat(`('token', `, size),
  'repeated curl users': (size) => repeat(`-u a:`, size),
  'a long curl user': (size) => `-u ${'a'.repeat(size)}`,
  'a vendor prefix with no digit': (size) => `sk-${'a'.repeat(size)}`,
  'many vendor prefixes': (size) => repeat(`sk-aaaaaaaaaaaaaaaaaaaaaa `, size),
  // a kept match is scanned again from the start of its value, so a key repeated with nothing between the copies must not be read to the end every time
  'a repeated key with an equals sign and no break': (size) => repeat(`token=`, size),
  'a repeated key with a colon and no break': (size) => repeat(`token:`, size),
  'a repeated encoded key and separator': (size) => repeat(`token%3D`, size),
  'a repeated key inside a key': (size) => repeat(`secret=password=`, size),
  'a repeated x-api-key with an equals sign': (size) => repeat(`x-api-key=`, size),
  'a repeated Authorization with no space': (size) => repeat(`Authorization:`, size),
  'a repeated key inside a header value': (size) => repeat(`x-api-key:x-api-key:`, size),
  'a repeated bracket assignment': (size) => repeat(`['token']=`, size),
  'a repeated name and value pair': (size) => repeat(`{"name":"token","value":`, size),
  'a repeated expression value': (size) => repeat(`token=$(`, size),
  'a repeated Bearer with a colon': (size) => repeat(`Bearer:Bearer:`, size),
  'a repeated concatenated key': (size) => repeat(`'?token=' + `, size),
  'a repeated concatenated key and literal': (size) => repeat(`'?token=' + 'a`, size),
  'a repeated assignment with a string prefix': (size) => repeat(`token := f`, size),
  'a repeated arrow key': (size) => repeat(`token =>`, size),
  'a repeated call pair for Authorization': (size) => repeat(`('Authorization', `, size),
  'a long userinfo password with many hosts': (size) => repeat(`http://a:${'p'.repeat(300)}`, size),
  'a repeated curl and glued -u': (size) => repeat(`curl -ua:`, size),
  'a long curl password': (size) => `curl -u a:${'p'.repeat(size)}`,
  'a repeated lowercase sk- run': (size) => repeat(`sk-${'a'.repeat(60)}`, size),
  'a long single line of mixed credentials': (size) => repeat(`?token=abc&x-api-key: def "token":"ghi" Bearer jkl ${FAKE_JWT} `, size),
  'a long line of spaces': (size) => `token${' '.repeat(size)}=`,
  'a long line of newlines after a key': (size) => `token:${'\n'.repeat(size)}x`,
};

describe('redactCredentials performance', () => {
  it.each(Object.entries(ADVERSARIAL))(
    'should handle a 200 KB adversarial input in linear time: %s',
    { timeout: LINEAR_TIME_TEST_TIMEOUT_MS },
    (_name, build) => {
      const input = build(SIZE);

      expect(input.length).toBeGreaterThanOrEqual(SIZE - 1);

      const { largeMs, boundMs } = measureGrowth((text) => redactCredentials(text), build, SIZE);

      expect(largeMs).toBeLessThan(boundMs);

      // the output of a big input is itself a valid input, and removing credentials twice changes nothing more
      const { text } = redactCredentials(input);

      expect(redactCredentials(text).text).toBe(text);
    }
  );

  it('should scale linearly on a mix of every kind of credential', { timeout: LINEAR_TIME_TEST_TIMEOUT_MS }, () => {
    const unit = `curl -H 'x-api-key: abc123def456' '<SERVICE_URL>/wms?token=abc123def456&layers=a' "token": "abc123" Bearer abc123def456 `;

    const { largeMs, boundMs } = measureGrowth(
      (text) => redactCredentials(text),
      (size) => repeat(unit, size),
      SIZE
    );

    expect(largeMs).toBeLessThan(boundMs);
  });

  it('should redact a real credential inside a 200 KB input of ordinary text', () => {
    const filler = repeat('The elevation service returns the height of a point; see the docs for layers and ids. ', SIZE);
    const input = `${filler}\n?token=abc123def456\n${filler}`;

    const result = redactCredentials(input);

    expect(result.text).toBe(`${filler}\n?token=<REDACTED>\n${filler}`);
    expect(result.redactions).toEqual([{ kind: 'token-param', count: 1 }]);
  });
});
