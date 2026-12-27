/* eslint-disable @typescript-eslint/naming-convention -- request and spec fixtures use the services' snake_case and PascalCase names */
import { describe, expect, it } from 'vitest';
import { buildSpecIndex, createRequestChecker, matchSpec, parseRequest, suggestRequest, type CheckResult } from '@src/requestCheck';
import { createChecker, loadCorpusSlice, miniSpec, specInputs } from './helpers';

const checker = createChecker();

/** The suggestion, run through the pipeline again like any pasted request: same operation, zero problems. */
function expectPasses(result: CheckResult): void {
  expect(result.suggestion).toBeDefined();

  const again = checker.check(result.suggestion?.text ?? '');

  expect(again.status).toBe('checked');
  expect(again.problems).toEqual([]);
  expect(again.operation ?? again.match).toBe(result.operation ?? again.match);
}

describe('suggestRequest', () => {
  it('should keep the curl shape and uses the documented host placeholder and <TOKEN>', () => {
    const result = checker.check(
      `curl --location 'https://geocoding.mycompany.com/api/v2/search/location/query?quer=school&limit=3&token=eyJhbGciOiJIUzI1NiJ9.abc.def' --header 'x-user-id: avi@mapcolonies.net'`
    );

    expect(result.suggestion).toMatchObject({ shape: 'curl', hostPlaceholder: { value: '<GEOCODING_URL>', source: 'docs' } });
    expect(result.suggestion?.text).toBe(
      `curl --location '<GEOCODING_URL>/search/location/query?query=school&limit=3&token=<TOKEN>' \\\n--header 'x-user-id: <X_USER_ID>'`
    );

    expectPasses(result);
  });

  it('should keep the raw URL shape', () => {
    const result = checker.check('https://dem.mycompany.com/search/control/tile?tile=RIT&token=<REDACTED>');

    expect(result.suggestion).toMatchObject({ shape: 'url', text: '<GEOCODING_URL>/search/control/tiles?tile=RIT&token=<TOKEN>' });

    expectPasses(result);
  });

  it('should give a bare JSON body a corrected JSON body', () => {
    const result = checker.check('{"request_id": "r-1", "chosen_result": 2, "user_id": "avi@mapcolonies.net"}');

    expect(result.suggestion?.shape).toBe('json');
    expect(JSON.parse(result.suggestion?.text ?? '')).toEqual({ request_id: 'r-1', chosen_result_id: 2, user_id: '<USER_ID>' });
    expect(result.suggestion?.text).not.toContain('mapcolonies');

    expectPasses(result);
  });

  it('should suggest curl when a URL comes with a body, since a URL cannot carry one', () => {
    const result = checker.check('POST https://dem.mycompany.com/points\n{"productType": "DTM"}');

    expect(result.suggestion?.shape).toBe('curl');
    expect(result.suggestion?.text).toContain(`--request POST '<ELEVATION_SERVICE_URL>/points'`);
    expect(result.suggestion?.text).toContain(`--data '{"productType":"DTM","positions":`);

    expectPasses(result);
  });

  it('should never echoes the consumer host, credentials or user ids, and keeps the values that are not the problem', () => {
    const result = checker.check(
      `curl -X POST 'https://secret-host.corp.example:8443/dem/points?token=abc123' -H 'Authorization: Bearer abc123' -H 'x-api-key: abc123' -H 'Content-Type: application/json' -H 'Cookie: sid=zzz' -d '{"positions":[{"longitude":35.2,"latitude":"x"}],"apiKey":"abc123"}'`
    );
    const text = result.suggestion?.text ?? '';
    for (const leaked of ['secret-host', 'corp.example', 'abc123', 'Bearer', 'Cookie', 'sid=zzz']) {
      expect(text).not.toContain(leaked);
    }

    expect(text).toContain('<ELEVATION_SERVICE_URL>/points?token=<TOKEN>');
    expect(text).toContain('"longitude":35.2');
    expect(text).not.toContain('apiKey'); // the API does not define it, the credential is the header

    expectPasses(result);
  });

  it('should turn an Authorization header into x-api-key: <TOKEN> and adds the header when no credential was sent', () => {
    expect(checker.check(`curl -X DELETE 'https://x.example.com/layers' -H 'Authorization: Bearer <REDACTED>'`).suggestion?.text).toBe(
      `curl --location '<REPLICA_SERVER_URL>/layers' \\\n--header 'x-api-key: <TOKEN>'`
    );
    expect(checker.check(`curl -X POST 'https://x.example.com/layers'`).suggestion?.text).toContain(`--header 'x-api-key: <TOKEN>'`);
  });

  it('should apply each repair: wrong method, missing field, bad enum, bad type, unknown parameter', () => {
    const wrongMethod = checker.check(`curl -X GET 'https://x.example.com/points?positions=1'`);

    expect(wrongMethod.suggestion?.changes).toEqual([
      'used POST instead of GET',
      'removed query parameter `positions`',
      'added a JSON body with the required fields',
    ]);

    expectPasses(wrongMethod);

    const enumFix = checker.check(`curl 'https://x.example.com/lookup/coordinates?lat=1&lon=2&target_grid=mgrs'`);

    expect(enumFix.suggestion?.text).toContain('target_grid=MGRS');

    expectPasses(enumFix);

    const typeFix = checker.check('{"request_id": "r", "chosen_result_id": "7", "user_id": "u"}');

    expect(JSON.parse(typeFix.suggestion?.text ?? '')).toMatchObject({ chosen_result_id: 7 });

    expectPasses(typeFix);

    const nothingClose = checker.check(`curl 'https://x.example.com/lookup/coordinates?lat=1&lon=2&target_grid=MGRS&colour=red'`);

    expect(nothingClose.suggestion?.text).not.toContain('colour');

    expectPasses(nothingClose);
  });

  it('should use a placeholder for values it cannot fix and for missing required values', () => {
    const result = checker.check('https://x.example.com/replica/123?token=<REDACTED>');

    // the replica API reads the token only from the X-API-KEY header, so a raw URL becomes a curl
    expect(result.suggestion?.text).toBe("curl --location '<REPLICA_SERVER_URL>/replica/<REPLICA_ID>' \\\n--header 'x-api-key: <TOKEN>'");

    expectPasses(result);
    const missing = checker.check('https://x.example.com/replica?geometry_type=point');

    expect(missing.suggestion?.text).toContain('replica_type=<REPLICA_TYPE>&layer_id=<LAYER_ID>');

    expectPasses(missing);
  });

  it('should repair JSON syntax and sets the Content-Type', () => {
    const result = checker.check(`curl -X POST https://x.example.com/points -d '{"positions": [{"longitude": 1, "latitude": 2},],}'`);

    expect(result.problems.map((problem) => problem.type)).toEqual(['bad_content_type', 'invalid_json']);
    expect(result.suggestion?.text).toContain(`--header 'Content-Type: application/json'`);
    expect(result.suggestion?.text).toContain(`--data '{"positions":[{"longitude":1,"latitude":2}]}'`);

    expectPasses(result);
  });

  it('should format a long body over several lines', () => {
    const result = checker.check(
      `curl -X POST https://x.example.com/points -H 'Content-Type: application/json' -d '{"positions": [{"longitude": 35.2001, "latitude": 32.4001}, {"longitude": 35.3001, "latitude": 32.5001}, {"longitude": 35.4001, "latitude": 32.6001}], "productType": "dtm"}'`
    );

    expect(result.suggestion?.text).toContain('--data \'{\n    "positions"');

    expectPasses(result);
  });

  describe('host placeholders', () => {
    it('should be overridable by config, with or without angle brackets', () => {
      const configured = createChecker({ hostPlaceholders: { 'geocoding-openapi': 'GEO_BASE_URL', 'elevation-openapi': '<DEM_HEIGHTS_URL>' } });
      const geo = configured.check('https://x.example.com/search/control/tile?tile=RIT');

      expect(geo.suggestion).toMatchObject({
        text: '<GEO_BASE_URL>/search/control/tiles?tile=RIT&token=<TOKEN>',
        hostPlaceholder: { value: '<GEO_BASE_URL>', source: 'config' },
      });
      expect(configured.check(`curl -X GET https://x.example.com/points`).suggestion?.text).toContain(`'<DEM_HEIGHTS_URL>/points'`);
      expect(configured.hostPlaceholder('feedback-api-openapi')).toEqual({ value: '<FEEDBACK_API_URL>', source: 'docs' });
    });

    it('should fall back to a name derived from the spec id when the docs do not give one', () => {
      expect(checker.check(`curl -X GET 'https://x.example.com/replica/latest?geometry_type=point'`).suggestion?.hostPlaceholder).toEqual({
        value: '<REPLICA_SERVER_URL>',
        source: 'derived',
      });
      expect(checker.hostPlaceholder('exporter-management-openapi')).toEqual({ value: '<EXPORTER_MANAGEMENT_URL>', source: 'derived' });
    });

    it('should use a custom token placeholder', () => {
      const custom = createRequestChecker(specInputs(), { tokenPlaceholder: '<API_TOKEN>' });

      expect(custom.check('https://x.example.com/search/control/tile?tile=RIT').suggestion?.text).toContain('token=<API_TOKEN>');
    });
  });

  describe('invalid enum values', () => {
    const post = (value: string): CheckResult =>
      checker.check(
        `curl -X POST https://x.example.com/points -H 'Content-Type: application/json' -d '{"positions":[{"longitude":1,"latitude":2}],"productType":"${value}"}'`
      );

    it('should keep the closest match for a typo, even when the schema has a default', () => {
      // the default of productType is MIXED, but DTMM is a slip of DTM
      const result = post('DTMM');

      expect(result.problems.map((problem) => problem.type)).toEqual(['bad_enum']);
      expect(result.problems[0]?.didYouMean).toBe('DTM');
      expect(result.suggestion?.text).toContain('"productType":"DTM"');
      expect(result.suggestion?.changes).toContain('corrected body field `productType` to the closest allowed value DTM');

      expectPasses(result);
    });

    it('should fall back to the schema default only when nothing is close, and say so in the change note', () => {
      const result = post('banana');

      expect(result.problems[0]?.didYouMean).toBeUndefined();
      expect(result.suggestion?.text).toContain('"productType":"MIXED"');
      expect(result.suggestion?.changes).toContain(
        'corrected body field `productType` to the schema default MIXED (no allowed value is close to the one given)'
      );

      expectPasses(result);
    });

    it('should keep the value that only differs by letter case: it is not a guess', () => {
      const result = post('dtm');

      expect(result.suggestion?.text).toContain('"productType":"DTM"');
      expect(result.suggestion?.changes).toContain('corrected body field `productType` to the closest allowed value DTM');

      expectPasses(result);
    });

    it('should keep the closest match when the schema has no default', () => {
      const api = createRequestChecker([
        miniSpec({
          paths: {
            '/things': {
              post: {
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: { type: 'object', required: ['kind'], properties: { kind: { type: 'string', enum: ['alpha', 'bravo'] } } },
                    },
                  },
                },
                responses: { 200: { description: 'ok' } },
              },
            },
          },
        }),
      ]);
      const result = api.check(`curl -X POST https://x.example.com/things -H 'Content-Type: application/json' -d '{"kind":"alpa"}'`);

      expect(result.suggestion?.text).toContain('"kind":"alpha"');
      expect(result.suggestion?.changes).toContain('corrected body field `kind` to the closest allowed value alpha');
    });

    it('should not use a default that is not an allowed value', () => {
      const api = createRequestChecker([
        miniSpec({
          paths: {
            '/things': {
              post: {
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['kind'],
                        properties: { kind: { type: 'string', enum: ['alpha', 'bravo'], default: 'zulu' } },
                      },
                    },
                  },
                },
                responses: { 200: { description: 'ok' } },
              },
            },
          },
        }),
      ]);
      const result = api.check(`curl -X POST https://x.example.com/things -H 'Content-Type: application/json' -d '{"kind":"alpa"}'`);

      expect(result.suggestion?.text).toContain('"kind":"alpha"');
    });

    describe('enum query parameter with a default', () => {
      const api = createRequestChecker([
        miniSpec({
          paths: {
            '/things': {
              get: {
                parameters: [{ name: 'sort', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'], default: 'desc' } }],
                responses: { 200: { description: 'ok' } },
              },
            },
          },
        }),
      ]);

      it.each(['ascending', 'asce'])('should turn sort=%s into asc, never into the default desc that inverts the order', (value) => {
        const result = api.check(`curl 'https://x.example.com/things?sort=${value}'`);

        expect(result.suggestion?.text).toContain('sort=asc');
        expect(result.suggestion?.text).not.toContain('sort=desc');
        expect(result.suggestion?.changes).toContain('replaced the value of `sort` with asc (the closest allowed value asc)');
      });

      it('should use the default when no allowed value is close', () => {
        const result = api.check(`curl 'https://x.example.com/things?sort=zzzzzz'`);

        expect(result.suggestion?.text).toContain('sort=desc');
        expect(result.suggestion?.changes).toContain(
          'replaced the value of `sort` with desc (the schema default desc (no allowed value is close to the one given))'
        );
      });
    });
  });

  describe('server base paths', () => {
    it('should put the spec server base path in the suggested path', () => {
      const api = createRequestChecker([
        miniSpec({
          servers: [{ url: 'https://api.example.com/v1' }],
          paths: {
            '/things/{id}': {
              get: {
                parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
                responses: { 200: { description: 'ok' } },
              },
            },
          },
        }),
      ]);
      const result = api.check(`curl 'https://mine.example.com/things/abc'`);

      expect(result.suggestion?.text).toContain(`'<MINI_URL>/v1/things/<ID>'`);
      expect(api.check(result.suggestion?.text ?? '').problems).toEqual([]);
    });
  });

  describe('when there is no suggestion', () => {
    it('should explain instead when the suggestion would not pass the same check', () => {
      // an impossible schema: the repaired body still fails minProperties, so it must not be offered
      const api = createRequestChecker([
        miniSpec({
          paths: {
            '/impossible': {
              post: {
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['a'],
                        properties: { a: { type: 'string' } },
                        additionalProperties: false,
                        minProperties: 2,
                      },
                    },
                  },
                },
                responses: { 200: { description: 'ok' } },
              },
            },
          },
        }),
      ]);
      const result = api.check(`curl -X POST https://x.example.com/impossible --json '{"b": 1}'`);

      expect(result.problems.length).toBeGreaterThan(0);
      expect(result.suggestion).toBeUndefined();
      expect(result.noSuggestion?.reason).toBe('failed_recheck');
      expect(result.noSuggestion?.explanation).toContain('could not be built that passes the check');
    });

    it('should explain a body that cannot be repaired', () => {
      const result = checker.check(`curl -X POST https://x.example.com/points -H 'Content-Type: application/json' -d '{"positions": ['`);

      expect(result.suggestion).toBeUndefined();
      expect(result.noSuggestion).toMatchObject({ reason: 'cannot_repair' });
    });

    it('should not guess a method and body for a bare URL that needs them', () => {
      const result = checker.check('https://x.example.com/search/control/tile?tile=RIT');

      expect(result.suggestion).toBeDefined();

      const index = checker.index;
      const request = parseRequest('https://x.example.com/feedbak');

      expect(request.kind).toBe('request');

      const match = request.kind === 'request' ? matchSpec(request.path, index) : undefined;

      expect(match?.status).toBe('near_match');

      const outcome =
        request.kind === 'request' && match !== undefined
          ? suggestRequest(request, match, index, { hostPlaceholder: checker.hostPlaceholder('feedback-api-openapi') })
          : undefined;

      expect(outcome).toMatchObject({ reason: 'method_unknown' });
    });

    it('should offer nothing for a request that is fine or was not checked', () => {
      const index = buildSpecIndex(specInputs());
      const fine = parseRequest('https://x.example.com/layers');
      const outcome =
        fine.kind === 'request'
          ? suggestRequest(fine, matchSpec(fine.path, index), index, { hostPlaceholder: { value: '<X>', source: 'config' } })
          : undefined;

      expect(outcome).toMatchObject({ reason: 'no_problems' });

      const other = parseRequest('https://x.example.com/wmts');
      const unchecked =
        other.kind === 'request'
          ? suggestRequest(other, matchSpec(other.path, index), index, { hostPlaceholder: { value: '<X>', source: 'config' } })
          : undefined;

      expect(unchecked).toMatchObject({ reason: 'not_checked' });
      expect(checker.check('https://x.example.com/layers').suggestion).toBeUndefined();
    });
  });

  it('should be tested against the five specs of the Corpus slice', () => {
    expect(loadCorpusSlice().openapi).toHaveLength(5);
  });

  describe('credentials under a misspelt or unknown name', () => {
    const SECRET = 's3cr3tValue123';
    const POINTS = 'curl -X POST https://elev.corp/points -H "Content-Type: application/json" -d';

    it.each([
      ['tokn', `{"positions":[{"longitude":"abc","latitude":32}],"tokn":"${SECRET}"}`],
      ['apiKy', `{"positions":[{"longitude":"abc","latitude":32}],"apiKy":"${SECRET}"}`],
      ['key', `{"positions":[{"longitude":"abc","latitude":32}],"key":"${SECRET}"}`],
      ['a nested header', `{"positions":[{"longitude":"abc","latitude":32}],"headers":{"x-api-ky":"${SECRET}"}}`],
    ])('should never echo the value of %s in a body', (_, body) => {
      const result = checker.check(`${POINTS} '${body}'`);

      expect(result.suggestion?.text).toBeDefined();
      expect(result.suggestion?.text).not.toContain(SECRET);
    });

    it('should not keep <REDACTED> that is part of a longer value', () => {
      const query = checker.check('https://geo.corp.internal/search/location/query?query=school%20<REDACTED>&limit=abc');
      const body = checker.check(`${POINTS} '{"positions":[{"longitude":"abc","latitude":32}],"note":"key <REDACTED>"}'`);

      expect(query.suggestion?.text).not.toMatch(/REDACTED/);
      expect(body.suggestion?.text).not.toMatch(/REDACTED/);
    });

    it.each([
      ['cookie', 'cookie'],
      ['session', 'sessionId'],
      ['signature', 'sig'],
      ['jwt', 'jwt'],
      ['tkn', 'tkn'],
    ])('should not carry an undeclared %s field into the suggestion', (_, field) => {
      const result = checker.check(`${POINTS} '{"positions":[{"longitude":"35","latitude":32}],"${field}":"Zq9SECRETv4lue"}'`);

      expect(result.suggestion?.text).toBeDefined();
      expect(result.suggestion?.text).not.toContain('Zq9SECRETv4lue');
      expect(result.suggestion?.changes.join(' ')).toContain(`removed the body field \`${field}\``);
    });

    it('should not echo a scheme-less internal host in a field that is not named like a URL', () => {
      const result = checker.check(`${POINTS} '{"positions":[{"longitude":"35","latitude":32}],"server":"geo.corp.internal"}'`);

      expect(result.suggestion?.text).not.toContain('geo.corp.internal');
    });

    it('should not echo a host written without a scheme in a url field', () => {
      const result = checker.check(`${POINTS} '{"positions":[{"longitude":"abc","latitude":32}],"callbackUrl":"my.host.corp:8080/hook"}'`);

      expect(result.suggestion?.text).not.toContain('my.host.corp');
    });
  });
});
