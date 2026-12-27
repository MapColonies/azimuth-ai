import { describe, expect, it } from 'vitest';
import { createRulesChecker } from '@src/requestCheck';
import { createRules, miniSpec } from './helpers';

const rules = createRules();

/** The replica API reads the token only from the `X-API-KEY` header (its `ApiKeyAuth` security scheme). */
describe('a suggestion passes the rules too', () => {
  it.each([
    ['a raw URL with no token', 'GET https://replica.mycorp.io/layers?limit=-5'],
    ['a raw URL with the token in the query', 'https://replica.mycorp.io/replica/abc?geometry=foo&token=<REDACTED>'],
  ])('should not offer a query token to an API that reads only the header (%s)', (_, input) => {
    const result = rules.check(input);
    const text = result.suggestion?.text ?? '';

    expect(result.suggestion).toBeDefined();
    expect(text).not.toMatch(/token=/);
    expect(text).toMatch(/^curl .*\\\n--header 'x-api-key: <TOKEN>'/s);
    expect(result.noSuggestion).toBeUndefined();
  });

  it('should pass the whole check again, apart from the token placeholder', () => {
    const result = rules.check('GET https://replica.mycorp.io/layers?limit=-5');
    const again = rules.check(result.suggestion?.text ?? '');

    expect(again.status).toBe('checked');
    expect(again.problems.filter((problem) => problem.type !== 'placeholder_credential')).toEqual([]);
  });

  it('should keep a query token where the API accepts one', () => {
    const result = rules.check('https://geo.mycorp.io/search/location/query?quer=school&token=<REDACTED>');

    expect(result.suggestion?.text).toContain('token=<TOKEN>');
  });

  it('should drop a suggestion the rules do not accept and say why', () => {
    // a token header the rules do not recognise as a token: the suggestion would be read as sent without one
    const odd = createRulesChecker(
      [
        miniSpec({
          paths: { '/things': { get: { responses: { '200': { description: 'ok' } } } } },
          components: { securitySchemes: { custom: { type: 'apiKey', in: 'header', name: 'X-Custom-Auth' } } },
        }),
      ],
      {}
    );
    const result = odd.check('curl https://x.example.com/things?bogus=1');

    expect(result.suggestion).toBeUndefined();
    expect(result.noSuggestion?.reason).toBe('failed_recheck');
    expect(result.noSuggestion?.explanation).toContain('no token');
  });
});
