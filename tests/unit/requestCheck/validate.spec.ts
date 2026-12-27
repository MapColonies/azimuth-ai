/* eslint-disable @typescript-eslint/naming-convention -- request and spec fixtures use the services' snake_case and PascalCase names */
import { describe, expect, it } from 'vitest';
import { createRequestChecker, type Problem } from '@src/requestCheck';
import { createChecker, miniSpec } from './helpers';

const checker = createChecker();

function problemsOf(text: string): Problem[] {
  const result = checker.check(text);

  expect(result.status).toBe('checked');

  return result.problems;
}

function shape(problems: Problem[]): string[] {
  return problems.map((problem) => `${problem.type} ${problem.location} ${problem.name}`);
}

describe('validate: query and path parameters', () => {
  it('should pass a correct request with credentials in every form', () => {
    expect(
      problemsOf(
        `curl 'https://x.example.com/search/location/query?query=school&limit=3&token=<REDACTED>' -H 'x-api-key: <REDACTED>' -H 'x-user-id: <REDACTED>' -H 'Authorization: Bearer <REDACTED>'`
      )
    ).toEqual([]);
  });

  it('should never reports credentials, declared or not, as errors', () => {
    // the elevation spec declares no token at all, the replica spec calls its header X-API-KEY
    expect(problemsOf('https://x.example.com/points?token=<REDACTED>&api_key=abc&access_token=abc')).toEqual([]);
    expect(problemsOf(`curl 'https://x.example.com/layers' -H 'X-API-KEY: <REDACTED>'`)).toEqual([]);
  });

  it('should report an unknown query parameter with the closest documented name', () => {
    const [problem, ...rest] = problemsOf('https://x.example.com/search/location/query?query=school&geoContext=%7B%7D');

    expect(rest).toEqual([]);
    expect(problem).toMatchObject({ type: 'unknown_parameter', location: 'query', name: 'geoContext', didYouMean: 'geo_context' });
    expect(problem?.message).toContain('GET /search/location/query');
  });

  it('should list the documented parameters when nothing is close', () => {
    const [problem] = problemsOf('https://x.example.com/lookup/coordinates?lat=1&lon=2&target_grid=MGRS&colour=red');

    expect(problem).toMatchObject({ type: 'unknown_parameter', name: 'colour' });
    expect(problem?.didYouMean).toBeUndefined();
    expect(problem?.message).toContain('lat, lon, target_grid');
  });

  it('should report a missing required parameter and links it to a misspelling', () => {
    expect(shape(problemsOf('https://x.example.com/replica?geometry_type=point&replica_type=snapshot'))).toEqual(['missing_required query layer_id']);

    const problems = problemsOf('https://x.example.com/lookup/coordinates?lat=1&lon=2&target=MGRS');

    expect(shape(problems)).toEqual(['unknown_parameter query target', 'missing_required query target_grid']);
    expect(problems[1]?.message).toContain('misspelling');
  });

  it('should report type, enum, range, pattern and format problems with expected and actual', () => {
    expect(problemsOf('https://x.example.com/lookup/coordinates?lat=north&lon=2&target_grid=MGRS')).toMatchObject([
      { type: 'bad_type', name: 'lat', expected: 'number', actual: '"north"' },
    ]);
    expect(problemsOf('https://x.example.com/lookup/coordinates?lat=1&lon=2&target_grid=grid')).toMatchObject([
      { type: 'bad_enum', name: 'target_grid', expected: 'one of: control, MGRS', actual: '"grid"' },
    ]);
    expect(problemsOf('https://x.example.com/lookup/coordinates?lat=91&lon=2&target_grid=MGRS')).toMatchObject([
      { type: 'out_of_range', name: 'lat', expected: 'a value <= 90', actual: '91' },
    ]);
    expect(problemsOf('https://x.example.com/search/location/query?query=school&limit=0')).toMatchObject([
      { type: 'out_of_range', name: 'limit', expected: 'a value >= 1' },
    ]);
    expect(problemsOf('https://x.example.com/search/control/tiles?tile=RIT&sub_tile=0x')).toMatchObject([{ type: 'bad_pattern', name: 'sub_tile' }]);

    const [late] = problemsOf('https://x.example.com/replica?geometry_type=point&replica_type=snapshot&layer_id=1&to=yesterday');

    expect(late).toMatchObject({ type: 'bad_format', name: 'to' });
    expect(late?.expected).toContain('date-time');
    expect(problemsOf('https://x.example.com/search/location/query?query=ab')).toMatchObject([
      { type: 'out_of_range', name: 'query', expected: 'at least 3 characters' },
    ]);
  });

  it('should suggest the closest enum value when the case is wrong', () => {
    const [problem] = problemsOf('https://x.example.com/lookup/coordinates?lat=1&lon=2&target_grid=mgrs');

    expect(problem).toMatchObject({ type: 'bad_enum', didYouMean: 'MGRS' });
  });

  it('should coerce numbers and booleans from their text and takes arrays as repeated or comma separated values', () => {
    expect(
      problemsOf(
        'https://x.example.com/search/location/query?query=port&limit=15&disable_fuzziness=true&source=google,osm&region=france&region=israel'
      )
    ).toEqual([]);
    expect(problemsOf('https://x.example.com/search/location/query?query=port&disable_fuzziness=maybe')).toMatchObject([
      { type: 'bad_type', name: 'disable_fuzziness', expected: 'boolean' },
    ]);
    expect(problemsOf('https://x.example.com/search/location/query?query=a&query=b&query=c')).toMatchObject([
      { type: 'bad_type', name: 'query', expected: 'a single value' },
    ]);
  });

  it('should read JSON-valued parameters such as geo_context and validates them', () => {
    expect(
      problemsOf('https://x.example.com/search/location/query?query=school&geo_context=%7B%22bbox%22%3A%5B1%2C2%2C3%2C4%5D%7D&geo_context_mode=bias')
    ).toEqual([]);
    expect(problemsOf('https://x.example.com/search/location/query?query=school&geo_context={"bbox":[1,2,3,4]}')).toEqual([]);
    expect(problemsOf('https://x.example.com/search/location/query?query=school&geo_context=bbox:1,2,3,4')).toMatchObject([
      { type: 'bad_type', name: 'geo_context' },
    ]);
    expect(problemsOf('https://x.example.com/search/location/query?query=school&geo_context=%5B1%2C2%5D')).toMatchObject([
      { type: 'schema_mismatch', name: 'geo_context' },
    ]);
  });

  it('should validate path parameters', () => {
    expect(problemsOf('https://x.example.com/replica/4ac9cb81-8d6c-425d-b808-0c868bbaa97c')).toEqual([]);
    expect(problemsOf('https://x.example.com/replica/123')).toMatchObject([{ type: 'bad_format', location: 'path', name: 'replicaId' }]);
    expect(problemsOf('https://x.example.com/export-tasks/abc')).toMatchObject([
      { type: 'bad_type', location: 'path', name: 'id', expected: 'number' },
    ]);
  });

  it('should not hold <PLACEHOLDER> or {template} values to their type', () => {
    expect(problemsOf('<GEOCODING_URL>/lookup/coordinates?lat=<LAT>&lon=<LON>&target_grid=<TARGET_GRID>&token=<TOKEN>')).toEqual([]);
    expect(problemsOf('<REPLICA_SERVER_URL>/replica/{replicaId}')).toEqual([]);
    expect(problemsOf('<REPLICA_SERVER_URL>/replica/<REPLICA_ID>')).toEqual([]);
  });
});

describe('validate: method', () => {
  it('should report a wrong method and what the spec allows', () => {
    const problems = problemsOf(`curl -X DELETE https://x.example.com/search/control/tiles?tile=RIT`);

    expect(problems).toMatchObject([{ type: 'wrong_method', location: 'method', name: 'DELETE', expected: 'one of: GET', didYouMean: 'GET' }]);
  });

  it('should hold curl to the method it really sends', () => {
    const [problem] = problemsOf(`curl 'https://x.example.com/points' -H 'x-api-key: <REDACTED>'`);

    expect(problem).toMatchObject({ type: 'wrong_method', name: 'GET', didYouMean: 'POST' });
    expect(problem?.message).toContain('curl sends GET');
  });

  it('should not hold a bare URL to a method it never stated', () => {
    const result = checker.check('https://x.example.com/points?token=<REDACTED>');

    expect(result.problems).toEqual([]);
    expect(result.notes.join(' ')).toContain('method was not given');
  });

  it('should report a body sent to an operation that takes none', () => {
    expect(problemsOf(`curl -X GET 'https://x.example.com/layers' -d '{"a": 1}'`)).toMatchObject([
      { type: 'unknown_parameter', location: 'body', expected: 'no request body' },
    ]);
  });
});

describe('validate: JSON bodies', () => {
  const post = (body: string, extra = `-H 'Content-Type: application/json'`): string =>
    `curl -X POST https://x.example.com/points ${extra} -d '${body}'`;

  it('should pass a correct body, including bare <REDACTED> values', () => {
    expect(problemsOf(post('{"positions": [{"longitude": 35.2, "latitude": 32.4}], "productType": "MIXED"}'))).toEqual([]);
    expect(problemsOf('{"request_id": "r", "chosen_result_id": 3, "user_id": <REDACTED>}')).toEqual([]);
  });

  it('should report a missing required field at the right depth', () => {
    expect(shape(problemsOf(post('{"productType": "DTM"}')))).toEqual(['missing_required body /positions']);
    expect(shape(problemsOf(post('{"positions": [{"longitude": 1}]}')))).toEqual(['missing_required body /positions/0/latitude']);
  });

  it('should report a missing body', () => {
    expect(problemsOf(`curl -X POST https://x.example.com/points -H 'Content-Type: application/json'`)).toMatchObject([
      { type: 'missing_required', location: 'body', name: '' },
    ]);
  });

  it('should report wrong types, enums and formats inside the body', () => {
    const problems = problemsOf(post('{"positions": [{"longitude": "35", "latitude": 32}], "productType": "dtm"}'));

    expect(problems).toMatchObject([
      { type: 'bad_type', name: '/positions/0/longitude', expected: 'number', actual: '"35" (string)' },
      { type: 'bad_enum', name: '/productType', didYouMean: 'DTM' },
    ]);
    expect(problemsOf('{"request_id": "r", "chosen_result_id": 1.5, "user_id": "u"}')).toMatchObject([
      { type: 'bad_format', name: '/chosen_result_id', expected: 'format int64' },
    ]);
    expect(
      problemsOf(
        '{"catalogRecordID": "not-a-uuid", "domain": "DEM", "artifactCRS": "4326", "webhook": [{"events": ["TASK_FAILED"], "url": "https://w"}]}'
      )
    ).toMatchObject([{ type: 'bad_format', name: '/catalogRecordID' }]);
  });

  it('should report unknown properties when the schema is closed, and misspelt ones even when it is open', () => {
    expect(
      problemsOf('{"catalogRecordID": "3fa85f64-5717-4562-b3fc-2c963f66afa6", "domain": "DEM", "artifactCRS": "4326", "webhook": [], "extra": 1}')
    ).toMatchObject([{ type: 'unknown_parameter', name: '/extra' }]);
    expect(shape(problemsOf(post('{"position": [], "positions": [{"longitude": 1, "latitude": 2}]}')))).toEqual([]);

    const typo = problemsOf(post('{"positions": [{"longitude": 1, "latitude": 2, "heigth": 3}], "productTyp": "DTM"}'));

    expect(typo).toMatchObject([{ type: 'unknown_parameter', name: '/productTyp', didYouMean: 'productType' }]);
  });

  it('should accept unknown properties the schema leaves open when they are not typos', () => {
    expect(problemsOf(post('{"positions": [{"longitude": 1, "latitude": 2}], "note": "x"}'))).toEqual([]);
  });

  it('should report a missing or wrong Content-Type for a curl JSON body', () => {
    const [missing] = problemsOf(post('{"positions": []}', ''));

    expect(missing).toMatchObject({ type: 'bad_content_type', expected: 'application/json' });
    expect(missing?.actual).toContain('x-www-form-urlencoded');
    expect(problemsOf(post('{"positions": []}', `-H 'Content-Type: text/plain'`))).toMatchObject([
      { type: 'bad_content_type', actual: 'text/plain' },
    ]);
    expect(problemsOf(`curl https://x.example.com/points --json '{"positions": []}'`)).toEqual([]);
  });

  it('should report invalid JSON and still checks what a repair can read', () => {
    const problems = problemsOf(post('{"positions": [{"longitude": 1, "latitude": 2},], "productType": "dtm"}'));

    expect(shape(problems)).toEqual(['invalid_json body ', 'bad_enum body /productType']);
    expect(problems[0]?.actual).toMatch(/JSON/);
  });

  it('should report a body that is not JSON at all', () => {
    expect(problemsOf(`curl -X POST https://x.example.com/points -H 'Content-Type: application/json' -d 'positions=1'`)).toMatchObject([
      { type: 'invalid_json' },
    ]);
  });

  it('should note a body that is read from a file instead of checking it', () => {
    const result = checker.check(`curl -X POST https://x.example.com/points -H 'Content-Type: application/json' -d @body.json`);

    expect(result.problems).toEqual([]);
    expect(result.notes.join(' ')).toContain('file');
  });

  it('should check a bare JSON body only by the content the match found', () => {
    expect(problemsOf('{"request_id": "r", "chosen_result_id": "1", "user_id": "u"}')).toMatchObject([
      { type: 'bad_type', name: '/chosen_result_id' },
    ]);
  });
});

describe('validate: OpenAPI dialects', () => {
  const things = (schema: Record<string, unknown>, extra: Record<string, unknown> = {}, openapi = '3.0.1'): ReturnType<typeof createRequestChecker> =>
    createRequestChecker([
      miniSpec({
        openapi,
        paths: {
          '/things': {
            post: {
              parameters: [{ name: 'size', in: 'query', schema: { type: 'integer', minimum: 1, exclusiveMinimum: true, maximum: 10 } }],
              requestBody: { required: true, content: { 'application/json': { schema } } },
              responses: { 200: { description: 'ok' } },
            },
          },
        },
        components: {
          schemas: {
            Name: { type: 'string', minLength: 2 },
            Shape: {
              oneOf: [
                { type: 'object', required: ['radius'], properties: { radius: { type: 'number' } } },
                { type: 'object', required: ['side'], properties: { side: { type: 'number' } } },
              ],
            },
          },
          ...extra,
        },
      }),
    ]);
  const run = (api: ReturnType<typeof createRequestChecker>, body: unknown): string[] =>
    shape(api.check(`curl -X POST https://x.example.com/things --json '${JSON.stringify(body)}'`).problems);

  it('should treat nullable: true as accepting null, on plain types and on $ref', () => {
    const api = things({
      type: 'object',
      properties: {
        nick: { type: 'string', nullable: true },
        name: { nullable: true, allOf: [{ $ref: '#/components/schemas/Name' }] },
        label: { $ref: '#/components/schemas/Name', nullable: true },
      },
    });

    expect(run(api, { nick: null, name: null, label: null })).toEqual([]);
    expect(run(api, { nick: 'a', name: 'ab', label: 'ab' })).toEqual([]);
    expect(run(api, { nick: 5 })).toEqual(['bad_type body /nick']);
    expect(run(api, { name: 'a' })).toEqual(['out_of_range body /name']);
  });

  it('should resolve $ref chains and keeps one error for a oneOf', () => {
    const api = things({ type: 'object', properties: { shape: { $ref: '#/components/schemas/Shape' } } });

    expect(run(api, { shape: { radius: 2 } })).toEqual([]);
    expect(run(api, { shape: { radius: 'x' } })).toEqual(['schema_mismatch body /shape']);
  });

  it('should convert boolean exclusiveMinimum', () => {
    const api = things({ type: 'object' });

    expect(api.check(`curl -X POST 'https://x.example.com/things?size=1' --json '{}'`).problems).toMatchObject([
      { type: 'out_of_range', name: 'size', expected: 'a value > 1' },
    ]);
    expect(api.check(`curl -X POST 'https://x.example.com/things?size=2' --json '{}'`).problems).toEqual([]);
    expect(api.check(`curl -X POST 'https://x.example.com/things?size=2.5' --json '{}'`).problems).toMatchObject([
      { type: 'bad_type', name: 'size', expected: 'integer' },
    ]);
  });

  it('should validate OpenAPI 3.1 documents with the same engine (type arrays)', () => {
    const api = things({ type: 'object', properties: { nick: { type: ['string', 'null'] } } }, {}, '3.1.0');

    expect(api.index.specs[0]?.openapiVersion).toBe('3.1.0');
    expect(run(api, { nick: null })).toEqual([]);
    expect(run(api, { nick: 1 })).toEqual(['bad_type body /nick']);
  });

  it('should merge path-level parameters, requires declared headers for curl only and ignores credential headers', () => {
    const api = createRequestChecker([
      miniSpec({
        paths: {
          '/items/{itemId}': {
            parameters: [
              { name: 'itemId', in: 'path', required: true, schema: { type: 'integer' } },
              { name: 'x-tenant', in: 'header', required: true, schema: { type: 'string', enum: ['a', 'b'] } },
              { name: 'x-api-key', in: 'header', required: true, schema: { type: 'string' } },
            ],
            get: { parameters: [{ name: 'verbose', in: 'query', schema: { type: 'boolean' } }], responses: { 200: { description: 'ok' } } },
          },
        },
      }),
    ]);

    expect(shape(api.check(`curl 'https://x.example.com/items/abc' -H 'x-tenant: c'`).problems)).toEqual([
      'bad_type path itemId',
      'bad_enum header x-tenant',
    ]);
    expect(shape(api.check(`curl 'https://x.example.com/items/1?verbose=true'`).problems)).toEqual(['missing_required header x-tenant']);
    expect(api.check('https://x.example.com/items/1').problems).toEqual([]);
  });
});
