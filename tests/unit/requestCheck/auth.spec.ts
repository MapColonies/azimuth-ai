import { describe, expect, it } from 'vitest';
import { findAuthenticationSource, findMentions, isPlaceholderCredential, type CheckResult, type Problem } from '@src/requestCheck';
import { createRules, mergedCorpus } from './helpers';

const rules = createRules();
const AUTH_PAGE = '/docs/MapColonies/authentication';
const GEO = '<GEOCODING_URL>/lookup/coordinates?lat=31.7&lon=34.8&target_grid=control';

function authProblems(result: CheckResult): Problem[] {
  return result.problems.filter((problem) => ['auth_error_mentioned', 'missing_credential', 'placeholder_credential'].includes(problem.type));
}

describe('401 and 403 in the message', () => {
  it.each([
    ['I get 401 when I call the geocoding service', 401, '401'],
    ['the response is HTTP/1.1 401', 401, '401'],
    ['it fails with status 403.', 403, '403'],
    ['{"message":"Unauthorized"}', 401, 'Unauthorized'],
    ['I am not authorized to read this layer', 401, 'not authorized'],
    ['The server answers Forbidden', 403, 'Forbidden'],
    ['I got Forbidden from the API', 403, 'Forbidden'],
    ['403 Forbidden', 403, '403'],
    ['{"status": 403, "error": "Forbidden"}', 403, '403'],
    ['missing api key on the call', undefined, 'missing api key'],
    ['access denied for my user', 403, 'access denied'],
    ['error: invalid token', undefined, 'invalid token'],
    ['הבקשה חוזרת עם לא מורשה', undefined, 'לא מורשה'],
    ['אני מקבל 401', 401, '401'],
    ['קיבלתי שגיאה 403', 403, '403'],
    ['הבקשה מחזירה 401', 401, '401'],
    ['401 בבקשה ל-WFS', 401, '401'],
  ])('should be found in "%s"', (message, status, keyword) => {
    const mention = findMentions(message)[0];

    expect(mention?.keyword).toBe(keyword);
    expect(mention?.status).toBe(status);
  });

  it.each([
    'lat=40.3 and lon=401',
    'the layer id is 4010',
    'the id is 1403',
    'zoom 14.03 and then 4.01',
    '<GEOCODING_URL>/lookup/coordinates?lat=31.401&lon=34',
    'ids 401,402 were returned',
    'my authorization header is set',
    'How are forbidden turns modelled in the OSM data model?',
    'Which tags mark a road where access is forbidden for trucks?',
    'How do I tag a forbidden turn relation in OSM?',
    'My export job is missing key fields in the response',
    'The elevation API returned 400 with invalid key positions',
    '{"maxResults": 403}',
    'limit: 401',
    'I got 403 results back from the WFS',
    'The response has 401 features',
    'Returns 401 rows',
    'the tile at row 403 returns an empty image',
    'error: page 401 of 500',
    'The zoom level must be between 0 and 403, it returns tiles',
    'forbidden turn restrictions return an error in routing',
    'קיבלתי 403 תוצאות מהשירות',
  ])('should not be found in "%s"', (message) => {
    expect(findMentions(message).map((mention) => mention.keyword)).toEqual([]);
  });

  it('should report a Hebrew 401 or 403 with the authentication page, with a request and without one', () => {
    const withRequest = rules.check(
      "אני מקבל 403 על הבקשה הזאת:\ncurl '<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities&token=<REDACTED>'"
    );
    const without = rules.check('הבקשה מחזירה 401');

    expect(withRequest.problems.map((problem) => problem.type)).toContain('auth_error_mentioned');
    expect(withRequest.auth?.permissionIssue).toBe(true);
    expect(withRequest.sources?.map((source) => source.role)).toContain('authentication');
    expect(without.auth?.mentions.map((mention) => mention.status)).toEqual([401]);
    expect(without.sources?.map((source) => source.path)).toContain(AUTH_PAGE);
  });

  it('should not offer a Suggested request when the only problem is a reported 401 or 403', () => {
    const result = rules.check(
      "אני מקבל 403 על הבקשה הזאת:\ncurl '<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities&token=<REDACTED>'"
    );

    expect(result.problems.map((problem) => problem.type)).toEqual(['auth_error_mentioned']);
    expect(result.suggestion).toBeUndefined();
  });

  it('should leave a question about OSM turn restrictions without an authentication problem, a hand-off flag or a forced source', () => {
    const result = rules.check('How do I tag a forbidden turn relation in OSM?');

    expect(authProblems(result)).toEqual([]);
    expect(result.auth?.permissionIssue).toBe(false);
    expect(result.sources).toBeUndefined();
    expect(rules.check('{"maxResults": 403}').auth?.permissionIssue).toBe(false);
  });

  it('should find none in any text block of the Corpus except the page that documents the 401', () => {
    const hits: string[] = [];
    for (const page of mergedCorpus().pages) {
      for (const section of page.sections) {
        for (const block of section.blocks) {
          const text = 'text' in block ? String(block.text) : 'code' in block ? String(block.code) : '';
          if (findMentions(text).length > 0) {
            hits.push(page.path);
          }
        }
      }
    }

    expect(hits.filter((path) => !/\/authentication$|elevation/.test(path))).toEqual([]);
  });

  it('should be reported with the authentication page as the source to cite, even when the message holds no request', () => {
    const result = rules.check('I keep getting 401 Unauthorized from the geocoding service, what is wrong?');

    expect(result.status).toBe('no_request');
    expect(authProblems(result)).toEqual([
      expect.objectContaining({
        type: 'auth_error_mentioned',
        location: 'message',
        name: '401',
        actual: '401, Unauthorized',
        source: { path: AUTH_PAGE, anchor: 'supplying-the-token', title: 'Authentication', role: 'authentication' },
      }),
    ]);
    expect(result.sources).toEqual([{ path: AUTH_PAGE, anchor: 'supplying-the-token', title: 'Authentication', role: 'authentication' }]);
    expect(result.auth).toEqual({
      mentions: [
        { status: 401, keyword: '401' },
        { status: 401, keyword: 'Unauthorized' },
      ],
      tokenSupplied: 'no_request',
      tokenRequired: false,
      permissionIssue: false,
    });
  });

  it('should explain a 401 by how the token is sent and a 403 by what the token may do', () => {
    const unauthorized = rules.check('401 unauthorized').problems[0];
    const forbidden = rules.check('403 forbidden').problems[0];

    expect(unauthorized?.message).toContain('`x-api-key` header or the `token` query parameter');
    expect(unauthorized?.message).toContain('can expire');
    expect(forbidden?.message).toContain('permissions');
    expect(forbidden?.message).not.toContain('can expire');
    expect(rules.check('403 forbidden').auth?.permissionIssue).toBe(true);
    expect(rules.check('401 unauthorized').auth?.permissionIssue).toBe(false);
  });

  it('should be found next to a pasted request too, and cite the authentication page beside the request check', () => {
    const result = rules.check(`I get 403 Forbidden with this: ${GEO} and my token`);

    expect(result.status).toBe('checked');
    expect(result.problems.map((problem) => problem.type)).toContain('auth_error_mentioned');
    expect(result.sources?.map((source) => source.path)).toContain(AUTH_PAGE);
  });
});

describe('a request without a token', () => {
  it('should be reported for a request to a service the docs describe, since every request needs a token', () => {
    const result = rules.check(`curl '${GEO}'`);

    expect(authProblems(result)).toMatchObject([
      {
        type: 'missing_credential',
        location: 'header',
        name: 'x-api-key',
        actual: '',
        message: 'The request sends no token, but the docs require one on every request. Add the header `x-api-key: <TOKEN>`.',
        source: { path: AUTH_PAGE, role: 'authentication' },
      },
    ]);
    expect(result.auth).toMatchObject({ tokenSupplied: 'none', tokenRequired: true });
  });

  it('should ask for the query parameter when the request is a raw URL, which cannot carry a header', () => {
    const problem = authProblems(rules.check(GEO))[0];

    expect(problem).toMatchObject({ type: 'missing_credential', location: 'query', name: 'token' });
    expect(problem?.message).toContain('`token=<TOKEN>`');
  });

  it('should be reported for an OGC request, whose docs examples carry the token in the query', () => {
    const result = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities');

    expect(authProblems(result)).toEqual([expect.objectContaining({ type: 'missing_credential', name: 'token' })]);
  });

  it.each([[`curl '${GEO}' -H 'x-api-key: <REDACTED>'`], [`${GEO}&token=<REDACTED>`]])(
    'should not be reported when a credential was there and was removed: %s',
    (text) => {
      const result = rules.check(text);

      expect(authProblems(result)).toEqual([]);
      expect(result.auth?.tokenSupplied).toBe('redacted');
    }
  );

  it('should be reported when the token goes where the docs do not read it: an Authorization header or an access_token parameter', () => {
    const bearer = authProblems(rules.check(`curl '${GEO}' -H 'Authorization: Bearer <REDACTED>'`));
    const parameter = authProblems(rules.check(`curl '${GEO}&access_token=<REDACTED>'`));

    expect(bearer).toEqual([
      expect.objectContaining({
        type: 'missing_credential',
        location: 'header',
        name: 'Authorization',
        message:
          'This API reads the token only from the `x-api-key` header or the `token` query parameter, not from the header `Authorization`, so the request arrives without a token.',
      }),
    ]);
    expect(parameter).toEqual([expect.objectContaining({ type: 'missing_credential', location: 'query', name: 'access_token' })]);
  });

  it('should not be reported for a request to a host and path the docs say nothing about', () => {
    const result = rules.check('curl https://api.example.com/v1/things?limit=3');

    expect(authProblems(result)).toEqual([]);
    expect(result.auth).toMatchObject({ tokenRequired: false, tokenSupplied: 'none' });
  });

  it('should be reported for a request to a host placeholder the docs use, even when the path is not one of a spec', () => {
    const result = rules.check(`curl '<GEOCODING_URL>/lookup/regions?lat=1'`);

    expect(authProblems(result).map((problem) => problem.type)).toEqual(['missing_credential']);
  });

  it('should be reported where the API reads the token: a spec that takes it only in a header does not read the query', () => {
    const query = rules.check(`curl '<REPLICA_SERVER_URL>/replica?geometry_type=point&replica_type=minutely&layer_id=1&token=<REDACTED>'`);
    const header = rules.check(`curl '<REPLICA_SERVER_URL>/replica?geometry_type=point&replica_type=minutely&layer_id=1' -H 'x-api-key: <REDACTED>'`);
    const none = rules.check(`curl '<REPLICA_SERVER_URL>/replica?geometry_type=point&replica_type=minutely&layer_id=1'`);

    expect(authProblems(query)).toEqual([
      expect.objectContaining({
        type: 'missing_credential',
        location: 'query',
        name: 'token',
        expected: 'a token in the `X-API-KEY` header',
        message:
          'This API reads the token only from the `X-API-KEY` header, not from the query parameter `token`, so the request arrives without a token.',
      }),
    ]);
    expect(authProblems(header)).toEqual([]);
    expect(authProblems(none)).toEqual([expect.objectContaining({ type: 'missing_credential', location: 'header', name: 'X-API-KEY' })]);
  });
});

describe('a placeholder sent as the token', () => {
  it.each([
    ['<TOKEN>'],
    ['[TOKEN]'],
    ['{token}'],
    ['<your token>'],
    ['<YOUR_API_KEY>'],
    ['YOUR_TOKEN'],
    ['YOUR-API-KEY'],
    ['your token here'],
    ['TOKEN'],
    ['token'],
    ['API_KEY'],
    ['xxxxxxxx'],
    ['********'],
    ['...'],
    ['Bearer <TOKEN>'],
    ['"YOUR_TOKEN"'],
    ['insert_your_token'],
    ['<TOKEN_2>'],
    ['<token>'],
    ['{{apiKey}}'],
    ['{{ secrets.API_KEY }}'],
    ['your-api-key'],
    ['%3CTOKEN%3E'],
    ['<PASSWORD>'],
    ['<YOUR_TOKEN>'],
    ['[your api key]'],
    ['{token}'],
  ])('should be recognised: %s', (value) => {
    expect(isPlaceholderCredential(value)).toBe(true);
  });

  it.each([
    ['<REDACTED>'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc'],
    ['9f8e7d6c5b4a'],
    ['Bearer 9f8e7d6c5b4a'],
    [''],
    ['my-company-token-4f8a2c'],
    ['<Q9w8E7r6T5y4>'],
    ['[a8F3k29d0Lm4]'],
    ['<Xy7Qp2Lm9Vt4Rk8Ws3Nd6Hb1Jc5Fg0Za>'],
  ])('should not be taken for a placeholder: %s', (value) => {
    expect(isPlaceholderCredential(value)).toBe(false);
  });

  it('should take the placeholders the redaction library reported as written', () => {
    expect(isPlaceholderCredential('MY_SECRET_KEY_HERE', ['MY_SECRET_KEY_HERE'])).toBe(true);
    expect(isPlaceholderCredential('MY_SECRET_KEY_HERE')).toBe(true);
    expect(isPlaceholderCredential('zzz-123', ['ZZZ-123'])).toBe(true);
    expect(isPlaceholderCredential('zzz-123')).toBe(false);
  });

  it.each([
    [`${GEO}&token=<TOKEN>`, 'query', 'token', '<TOKEN>'],
    [`${GEO}&token=YOUR_TOKEN`, 'query', 'token', 'YOUR_TOKEN'],
    [`curl '${GEO}' --header 'x-api-key: <TOKEN>'`, 'header', 'x-api-key', '<TOKEN>'],
    [`curl '${GEO}' -H 'x-api-key: YOUR_API_KEY'`, 'header', 'x-api-key', 'YOUR_API_KEY'],
  ])('should be reported with the authentication page to cite: %s', (text, location, name, actual) => {
    const result = rules.check(text);

    expect(authProblems(result)).toMatchObject([
      { type: 'placeholder_credential', location, name, actual, source: { path: AUTH_PAGE, role: 'authentication' } },
    ]);
    expect(result.auth?.tokenSupplied).toBe('placeholder');
    expect(result.sources?.map((source) => source.path)).toContain(AUTH_PAGE);
  });

  it('should be told by the placeholders the redaction library reported', () => {
    const custom = createRules({ placeholderCredentials: ['ZZZ-123'] });

    expect(authProblems(custom.check(`${GEO}&token=ZZZ-123`)).map((problem) => problem.type)).toEqual(['placeholder_credential']);
    expect(authProblems(rules.check(`${GEO}&token=ZZZ-123`))).toEqual([]);
  });

  it('should not be reported when another credential was removed next to it', () => {
    const result = rules.check(`curl '${GEO}&token=<TOKEN>' -H 'x-api-key: <REDACTED>'`);

    expect(authProblems(result)).toEqual([]);
  });
});

describe('the authentication page', () => {
  it('should be found in the Corpus: the page that explains token and x-api-key, with its section about supplying the token', () => {
    expect(findAuthenticationSource(mergedCorpus())).toEqual({
      path: AUTH_PAGE,
      anchor: 'supplying-the-token',
      title: 'Authentication',
      role: 'authentication',
    });
  });

  it('should fall back to the documented route when the Corpus has none, and follow a configured one', () => {
    expect(findAuthenticationSource(undefined)).toEqual({ path: AUTH_PAGE, title: 'Authentication', role: 'authentication' });
    expect(findAuthenticationSource({ pages: [] }, '/docs/Other/auth').path).toBe('/docs/Other/auth');
    expect(createRules({ authenticationPath: '/docs/MapColonies/authentication' }).check('I get 401').sources?.[0]?.path).toBe(AUTH_PAGE);
  });
});

describe('requests to hosts the docs show only as third-party examples', () => {
  it.each([
    'https://ows.terrestris.de/osm/service?service=WMS&request=GetCapabilities',
    'http://cite.deegree.org/deegree-webservices-3.4-RC3/services/wmts100?service=WMTS&request=GetCapabilities',
  ])('should not be told to add a MapColonies token: %s', (text) => {
    const result = rules.check(text);

    expect(authProblems(result)).toEqual([]);
    expect(result.auth?.tokenRequired).toBe(false);
  });

  it('should still be told to add one for a documented MapColonies placeholder host', () => {
    const result = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities');

    expect(authProblems(result).map((problem) => problem.type)).toEqual(['missing_credential']);
    expect(result.auth?.tokenRequired).toBe(true);
  });
});
