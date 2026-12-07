import { describe, expect, it } from 'vitest';
import { findCredential } from '@src/workedExamples/credentialScan';

describe('findCredential', function () {
  it.each([
    ['a password in prose', 'my password is Hunter2Secret!'],
    ['a secret in prose', 'the secret is s3cr3tValue'],
    ['an api key in prose', 'I send api key abcd1234efgh5678 in the header'],
    ['an access token header without a colon', 'header x-access-token abcd1234efgh5678abcd'],
    ['a key that follows "api-key"', 'my api-key abcd1234efgh5678wxyz'],
    ['a token in a query string hidden by a zero-width space', 'GET /points?to​ken=abcd1234efgh5678abcd'],
    ['a mixed case password with a symbol', 'the password is Hunter!Secret'],
    ['a key on its own in a code block', 'curl -H "x-key: 9f8e7d6c5b4a39281706f5e4d3c2b1a0"'],
  ])('should find %s', function (_name, text) {
    expect(findCredential(text)).toBeDefined();
  });

  it('should name only the kind of the finding', function () {
    expect(findCredential('my password is Hunter2Secret!')).toBe('credentialWord');
    expect(findCredential('send abcd1234efgh5678abcd along')).toBe('longMixedRun');
    expect(findCredential('Authorization: Bearer abcdefghijklmnopqrstuvwx')).toBe('redaction');
  });

  it.each([
    ['a documented placeholder', 'Send the header x-api-key: <TOKEN> and ?token={token} or ${API_KEY} or {{ secret }}.'],
    ['prose about tokens', 'An API token is required; see the authentication page for how to get a token and how long it lives.'],
    ['a token endpoint path', 'Call the token endpoint at /api/v1/auth/token to get a token.'],
    ['identifiers with a digit or two', 'Use maxHorizontalAccuracyCE90 and the mc:MC3DRecord typename of the catalog.'],
    ['a coordinate list', 'Send the positions 35.2005205,31.7728728 and 35.2006515,31.7727207 in one request.'],
    ['a password word with no value', 'You need a password to sign in, and the secret stays with the owner of the account.'],
    ['an uuid', 'The layer 3fa85f64-5717-4562-b3fc-2c963f66afa6 is public.'],
  ])('should accept %s', function (_name, text) {
    expect(findCredential(text)).toBeUndefined();
  });
});
