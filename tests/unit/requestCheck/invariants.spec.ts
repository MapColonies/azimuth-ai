import { describe, expect, it } from 'vitest';
import { createRequestChecker, parseRequest, type CheckResult, type ParsedRequest, type Problem } from '@src/requestCheck';
import { createChecker, loadCorpusSlice, type CorpusSlice } from './helpers';

const checker = createChecker();

interface Example {
  source: 'docs code block' | 'spec example';
  where: string;
  text: string;
}

/** Sections whose JSON blocks are responses or webhook callback payloads, not requests to the API. */
const PAYLOAD_SECTION = /Appendix/;

interface Block {
  type: string;
  code?: string;
}

function codeBlocks(slice: CorpusSlice): { page: string; headingPath: string[]; code: string }[] {
  const found: { page: string; headingPath: string[]; code: string }[] = [];
  for (const page of slice.pages) {
    for (const section of page.sections) {
      for (const block of section.blocks as Block[]) {
        if (block.type === 'code' && block.code !== undefined) {
          found.push({ page: page.path, headingPath: section.headingPath ?? [], code: block.code });
        }
      }
    }
  }
  return found;
}

/** Every Corpus code block that is a request for one of the five specs (the path, or for a bare body its properties, match exactly one spec). */
function documentedRequests(slice: CorpusSlice): { examples: Example[]; payloads: Example[] } {
  const examples: Example[] = [];
  const payloads: Example[] = [];
  for (const block of codeBlocks(slice)) {
    const result = checker.check(block.code);
    if (result.status !== 'checked') {
      continue;
    }
    const example: Example = { source: 'docs code block', where: `${block.page} > ${block.headingPath.join(' > ')}`, text: block.code };
    (PAYLOAD_SECTION.test(block.headingPath.join(' > ')) ? payloads : examples).push(example);
  }
  return { examples, payloads };
}

/** The specs' own examples: request body examples and the URLs their parameter examples build. */
function specExamples(): Example[] {
  const examples: Example[] = [];
  for (const spec of checker.index.specs) {
    const seen = new Set<string>();
    for (const entry of spec.entries) {
      if (seen.has(entry.template)) {
        continue;
      }
      seen.add(entry.template);
      for (const operation of entry.operations.values()) {
        for (const body of operation.body?.examples ?? []) {
          examples.push({
            source: 'spec example',
            where: `${spec.id} ${operation.method} ${operation.template} requestBody example`,
            text: JSON.stringify(body),
          });
        }
        const query = operation.parameters.filter((parameter) => parameter.in === 'query');
        const withExamples = query.filter((parameter) => parameter.example !== undefined);
        const requiredWithoutExample = query.filter((parameter) => parameter.required && !withExamples.includes(parameter));
        if (operation.method === 'GET' && withExamples.length > 0 && requiredWithoutExample.length === 0) {
          const pairs = withExamples.map((parameter) => `${parameter.name}=${String(parameter.example)}`);
          examples.push({
            source: 'spec example',
            where: `${spec.id} ${operation.method} ${operation.template} parameter examples`,
            text: `<HOST>${operation.template}?${pairs.join('&')}`,
          });
        }
      }
    }
  }
  return examples;
}

describe('invariant 1: documented example requests pass the check with zero problems', () => {
  const slice = loadCorpusSlice();
  const { examples, payloads } = documentedRequests(slice);

  it('should find the documented requests that target the five specs', () => {
    // 22 requests: 18 geocoding curls (8 operations), 1 elevation curl and 1 elevation JSON body, the export Step 2 body and the feedback curl
    expect(examples).toHaveLength(22);

    const specs = examples.map((example) => checker.check(example.text).spec?.id);
    const count = (id: string): number => specs.filter((spec) => spec === id).length;

    expect({
      geocoding: count('geocoding-openapi'),
      elevation: count('elevation-openapi'),
      exporter: count('exporter-management-openapi'),
      feedback: count('feedback-api-openapi'),
      replica: count('replica-server-openapi'),
    }).toEqual({
      geocoding: 18,
      elevation: 2,
      exporter: 1,
      feedback: 1,
      replica: 0,
    });
  });

  it.each(examples.map((example) => [example.where, example] as const))('should pass for %s', (_, example) => {
    const result = checker.check(example.text);

    expect(result.status).toBe('checked');
    expect(result.problems).toEqual([]);
    expect(result.suggestion).toBeUndefined();
  });

  it('should check every curl block that targets a spec path, selected without the checker', () => {
    // an independent criterion: a curl whose URL (placeholder host or absolute) ends in the path template of one of the specs
    const paths = checker.index.specs.flatMap((spec) =>
      spec.entries.map((entry) => {
        const source = entry.template
          .split('/')
          .map((segment) => (segment.includes('{') ? '[^/\\s?]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
          .join('/');
        return new RegExp(`(?:_URL>|https?://[^/\\s'"]+)(?:/[\\w.{}-]+)*?${source}(?=[?\\s'"]|$)`, 'i');
      })
    );
    const curls = codeBlocks(slice).filter((block) => /\bcurl\b/.test(block.code) && paths.some((path) => path.test(block.code)));

    expect(curls).toHaveLength(20);

    for (const block of curls) {
      const result = checker.check(block.code);

      expect({ where: block.page, status: result.status, problems: result.problems }).toEqual({ where: block.page, status: 'checked', problems: [] });
    }
  });

  it('should cover every geocoding operation the docs show a request for', () => {
    const operations = new Set(examples.map((example) => checker.check(example.text).operation));

    expect([...operations].map((operation) => operation ?? '').sort((a, b) => a.localeCompare(b))).toEqual([
      'GET /lookup/coordinates',
      'GET /search/control/items',
      'GET /search/control/routes',
      'GET /search/control/tiles',
      'GET /search/location/query',
      'GET /search/location/regions',
      'GET /search/location/sources',
      'GET /search/MGRS/tiles',
      'POST /export-tasks',
      'POST /feedback',
      'POST /points',
    ]);
  });

  it('should leave out the Appendix JSON blocks, which are task responses and webhook payloads rather than requests', () => {
    expect(payloads).toHaveLength(3);

    for (const payload of payloads) {
      const { problems } = checker.check(payload.text);

      expect(problems.map((problem) => problem.name)).toContain('/status');
    }
  });

  it('should also passes the specs own examples', () => {
    const own = specExamples();

    // the elevation requestBody example and the geocoding `mgrs` parameter example
    expect(own).toHaveLength(2);

    for (const example of own) {
      const result = checker.check(example.text);

      expect(result.status).toBe('checked');
      expect(result.problems).toEqual([]);
    }
  });

  it('should not stop at what the docs show: every operation of the five specs has a request that passes', () => {
    const requests = [
      `curl 'https://x.example.com/search/query?query=school'`,
      `curl 'https://x.example.com/search/location/query?query=school&source=google&region=france&limit=2&disable_fuzziness=true'`,
      `curl 'https://x.example.com/search/location/regions'`,
      `curl 'https://x.example.com/search/MGRS/tiles?tile=33UUU6099626777'`,
      `curl 'https://x.example.com/export-tasks/12'`,
      `curl 'https://x.example.com/replica?geometry_type=point&replica_type=delta&layer_id=3&sort=asc&to=2023-05-08T17:44:01Z'`,
      `curl 'https://x.example.com/replica/latest?geometry_type=polygon&replica_type=snapshot&layer_id=3'`,
      `curl 'https://x.example.com/replica/4ac9cb81-8d6c-425d-b808-0c868bbaa97c'`,
      `curl 'https://x.example.com/layers'`,
    ];
    const results = requests.map((request) => checker.check(request));

    expect(results.map((result) => [result.status, result.problems.length])).toEqual(requests.map(() => ['checked', 0]));
  });
});

interface Variant {
  name: string;
  input: string;
  /** `type location name` of every problem, in order. */
  problems: string[];
  suggestion: string;
}

const HOST = 'https://api.customer-site.example:8443/services/v3';

const variants: Variant[] = [
  {
    name: 'wrong parameter name (geocoding query)',
    input: `curl --location '${HOST}/search/location/query?quer=school' --header 'x-api-key: <REDACTED>' --header 'x-user-id: <REDACTED>'`,
    problems: ['unknown_parameter query quer', 'missing_required query query'],
    suggestion: `curl --location '<GEOCODING_URL>/search/location/query?query=school' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'x-user-id: <X_USER_ID>'`,
  },
  {
    name: 'wrong parameter name (geocoding grid conversion, raw URL)',
    input: `${HOST}/lookup/coordinates?lat=52.5&lon=12.9&targetGrid=control&token=<REDACTED>`,
    problems: ['unknown_parameter query targetGrid', 'missing_required query target_grid'],
    suggestion: '<GEOCODING_URL>/lookup/coordinates?lat=52.5&lon=12.9&target_grid=control&token=<TOKEN>',
  },
  {
    name: 'wrong field name in a JSON body (feedback)',
    input: '{"request_id": "4ac9cb81-8d6c-425d-b808-0c868bbaa97c", "chosen_result": 1, "user_id": <REDACTED>}',
    problems: ['missing_required body /chosen_result_id', 'unknown_parameter body /chosen_result'],
    suggestion: '{"request_id":"4ac9cb81-8d6c-425d-b808-0c868bbaa97c","user_id":"<USER_ID>","chosen_result_id":1}',
  },
  {
    name: 'missing required field (elevation positions)',
    input: `curl -X POST ${HOST}/points -H 'Content-Type: application/json' -H 'x-api-key: <REDACTED>' -d '{"productType": "DTM"}'`,
    problems: ['missing_required body /positions'],
    suggestion: `curl --location --request POST '<ELEVATION_SERVICE_URL>/points' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'Content-Type: application/json' \\\n--data '{"productType":"DTM","positions":[{"longitude":"<LONGITUDE>","latitude":"<LATITUDE>"}]}'`,
  },
  {
    name: 'missing required query parameter (replica layer_id)',
    input: `curl '${HOST}/replica?geometry_type=point&replica_type=snapshot' -H 'X-API-KEY: <REDACTED>'`,
    problems: ['missing_required query layer_id'],
    suggestion: `curl --location '<REPLICA_SERVER_URL>/replica?geometry_type=point&replica_type=snapshot&layer_id=<LAYER_ID>' \\\n--header 'x-api-key: <TOKEN>'`,
  },
  {
    name: 'missing required field deep inside the body (elevation latitude)',
    input: `curl -X POST ${HOST}/points --json '{"positions": [{"longitude": 35.2}]}'`,
    problems: ['missing_required body /positions/0/latitude'],
    suggestion: `curl --location --request POST '<ELEVATION_SERVICE_URL>/points' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'Content-Type: application/json' \\\n--data '{"positions":[{"longitude":35.2,"latitude":"<LATITUDE>"}]}'`,
  },
  {
    name: 'bad type in a query parameter (geocoding lat)',
    input: `curl '${HOST}/lookup/coordinates?lat=north&lon=12.9&target_grid=control' -H 'x-api-key: <REDACTED>'`,
    problems: ['bad_type query lat'],
    suggestion: `curl --location '<GEOCODING_URL>/lookup/coordinates?lat=<LAT>&lon=12.9&target_grid=control' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'x-user-id: <X_USER_ID>'`,
  },
  {
    name: 'bad type in a body (feedback id written as text)',
    input: `curl -X POST ${HOST}/feedback -H 'Content-Type: application/json' -d '{"request_id": "r-1", "chosen_result_id": "1", "user_id": "u"}'`,
    problems: ['bad_type body /chosen_result_id'],
    suggestion: `curl --location --request POST '<FEEDBACK_API_URL>/feedback' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'Content-Type: application/json' \\\n--data '{"request_id":"r-1","chosen_result_id":1,"user_id":"<USER_ID>"}'`,
  },
  {
    name: 'bad enum in a query parameter (geocoding target_grid)',
    input: `${HOST}/lookup/coordinates?lat=1&lon=2&target_grid=utm`,
    problems: ['bad_enum query target_grid'],
    suggestion: '<GEOCODING_URL>/lookup/coordinates?lat=1&lon=2&target_grid=<TARGET_GRID>&token=<TOKEN>',
  },
  {
    name: 'bad enum in a body (elevation productType, wrong case)',
    input: `curl -X POST ${HOST}/points -H 'Content-Type: application/json' -d '{"positions": [{"longitude": 35.2, "latitude": 32.4}], "productType": "mixed"}'`,
    problems: ['bad_enum body /productType'],
    suggestion: `curl --location --request POST '<ELEVATION_SERVICE_URL>/points' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'Content-Type: application/json' \\\n--data '{"positions":[{"longitude":35.2,"latitude":32.4}],"productType":"MIXED"}'`,
  },
  {
    name: 'wrong method (GET on the elevation POST endpoint)',
    input: `curl -X GET '${HOST}/points?token=<REDACTED>'`,
    problems: ['wrong_method method GET', 'missing_required body '],
    suggestion: `curl --location --request POST '<ELEVATION_SERVICE_URL>/points?token=<TOKEN>' \\\n--header 'Content-Type: application/json' \\\n--data '{"positions":[{"longitude":"<LONGITUDE>","latitude":"<LATITUDE>"}]}'`,
  },
  {
    name: 'wrong method (POST on a geocoding GET endpoint)',
    input: `curl -X POST '${HOST}/search/location/query?query=school' -H 'x-api-key: <REDACTED>' -d '{"query": "school"}'`,
    problems: ['wrong_method method POST', 'unknown_parameter body '],
    suggestion: `curl --location '<GEOCODING_URL>/search/location/query?query=school' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'x-user-id: <X_USER_ID>'`,
  },
  {
    name: 'unknown path (typo in a geocoding path)',
    input: `curl '${HOST}/search/control/tile?tile=RIT' -H 'x-api-key: <REDACTED>'`,
    problems: ['unknown_path url /services/v3/search/control/tile'],
    suggestion: `curl --location '<GEOCODING_URL>/search/control/tiles?tile=RIT' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'x-user-id: <X_USER_ID>'`,
  },
  {
    name: 'unknown path (export-task without the s)',
    input: `curl -X POST '${HOST}/export-task' -H 'Content-Type: application/json' -d '{"catalogRecordID": "3fa85f64-5717-4562-b3fc-2c963f66afa6", "domain": "RASTER", "artifactCRS": "4326", "webhook": [{"events": ["TASK_COMPLETED"], "url": "https://hook.customer-site.example"}]}'`,
    problems: ['unknown_path url /services/v3/export-task'],
    suggestion: `curl --location --request POST '<EXPORTER_MANAGEMENT_URL>/export-tasks' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'Content-Type: application/json' \\\n--data '${JSON.stringify(
      {
        catalogRecordID: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
        domain: 'RASTER',
        artifactCRS: '4326',
        webhook: [{ events: ['TASK_COMPLETED'], url: '<WEBHOOK_URL>' }],
      },
      null,
      4
    )}'`,
  },
  {
    name: 'bad format (replica id that is not a UUID)',
    input: `${HOST}/replica/42?token=<REDACTED>`,
    problems: ['bad_format path replicaId'],
    // the replica API reads the token only from the X-API-KEY header, so a raw URL becomes a curl
    suggestion: `curl --location '<REPLICA_SERVER_URL>/replica/<REPLICA_ID>' \\\n--header 'x-api-key: <TOKEN>'`,
  },
  {
    name: 'curl -d without a Content-Type',
    input: `curl -X POST ${HOST}/points -H 'x-api-key: <REDACTED>' -d '{"positions": [{"longitude": 35.2, "latitude": 32.4}]}'`,
    problems: ['bad_content_type header Content-Type'],
    suggestion: `curl --location --request POST '<ELEVATION_SERVICE_URL>/points' \\\n--header 'x-api-key: <TOKEN>' \\\n--header 'Content-Type: application/json' \\\n--data '{"positions":[{"longitude":35.2,"latitude":32.4}]}'`,
  },
];

describe('invariant 2: realistic broken variants get the precise problem and a suggestion that passes', () => {
  it.each(variants.map((variant) => [variant.name, variant] as const))('should handle %s', (_, variant) => {
    const result: CheckResult = checker.check(variant.input);

    expect(result.status).toBe('checked');
    expect(result.problems.map((problem: Problem) => `${problem.type} ${problem.location} ${problem.name}`)).toEqual(variant.problems);

    for (const problem of result.problems) {
      expect(problem.message.length).toBeGreaterThan(10);
    }

    expect(result.suggestion?.text).toBe(variant.suggestion);
    expect(result.noSuggestion).toBeUndefined();

    // the suggestion passes the same check, on the same operation, and never echoes the consumer's host or credentials
    const again = checker.check(variant.suggestion);

    expect(again.status).toBe('checked');
    expect(again.problems).toEqual([]);
    expect(again.operation).toBe(result.operation);
    expect(variant.suggestion).not.toMatch(/customer-site|<REDACTED>/);
    expect(variant.suggestion).not.toMatch(/https?:\/\/(?!hook\.customer-site)/);
  });

  it('should cover every kind of problem the task names', () => {
    const kinds = new Set(variants.flatMap((variant) => variant.problems.map((problem) => problem.split(' ')[0])));
    for (const kind of ['unknown_parameter', 'missing_required', 'bad_type', 'bad_enum', 'wrong_method', 'unknown_path', 'bad_format']) {
      expect([...kinds]).toContain(kind);
    }
  });

  it('should explain an unsuggestable break without offering a request', () => {
    const result = checker.check(`curl -X POST ${HOST}/points -H 'Content-Type: application/json' -d '{"positions": ['`);

    expect(result).toMatchObject({ status: 'checked', noSuggestion: { reason: 'cannot_repair' } });
    expect(result.suggestion).toBeUndefined();
  });
});

describe('invariant 3: unsupported inputs are declined', () => {
  it.each([
    [
      'fetch',
      `fetch('${HOST}/points', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ positions: [] }) })`,
    ],
    ['await fetch', `const response = await fetch(\`\${base}/search/query?query=school\`);`],
    ['axios.get', `axios.get('${HOST}/layers', { headers: { 'x-api-key': key } })`],
    ['axios config', `axios({ method: 'post', url: '${HOST}/feedback', data: { request_id: 'r' } })`],
    [
      'XML body with a POST',
      `POST ${HOST}/csw?token=<REDACTED>\n<?xml version="1.0" encoding="UTF-8"?>\n<csw:GetRecords service="CSW" version="2.0.2"></csw:GetRecords>`,
    ],
    ['curl with an XML body', `curl -X POST '${HOST}/wfs' -H 'Content-Type: text/xml' -d '<wfs:GetFeature service="WFS" version="2.0.0"/>'`],
  ])('should decline %s', (_, text) => {
    const result = checker.check(text);

    expect(result.status).toBe('unsupported');
    expect(result.unsupported?.message).toMatch(/not supported yet|Only raw URLs, curl commands and JSON bodies/);
    expect(result.problems).toEqual([]);
    expect(result.suggestion).toBeUndefined();
  });

  it('should read at most one request: the first one', () => {
    const first = parseRequest(`curl '${HOST}/layers' and also curl '${HOST}/points'`) as ParsedRequest;

    expect(first.path).toBe('/services/v3/layers');
  });
});

describe('invariant 4: the check runs only when exactly one spec matches', () => {
  it('should not check a request for a service without a spec', () => {
    const result = checker.check(`curl '${HOST}/wmts/1.0.0/WMTSCapabilities.xml?token=<REDACTED>'`);

    expect(result).toMatchObject({ status: 'no_spec_match', problems: [], match: { status: 'none' }, noSuggestion: { reason: 'not_checked' } });
    expect(result.suggestion).toBeUndefined();
  });

  it('should not check, and says so, when several specs match', () => {
    const slice = loadCorpusSlice();
    const twin = slice.openapi.find((spec) => spec.id === 'elevation-openapi')!;
    const duplicated = createRequestChecker([...slice.openapi, { ...twin, id: 'elevation-copy-openapi' }], { corpus: slice });
    const result = duplicated.check(`curl -X POST '${HOST}/points' -H 'Content-Type: application/json' -d '{"positions": []}'`);

    expect(result).toMatchObject({
      status: 'ambiguous',
      problems: [],
      match: { status: 'ambiguous', specIds: ['elevation-openapi', 'elevation-copy-openapi'] },
      noSuggestion: { reason: 'not_checked' },
    });
    expect(result.suggestion).toBeUndefined();
  });

  it('should answer a message without a request with no_request', () => {
    expect(checker.check('Which token do I need for the elevation service?')).toMatchObject({ status: 'no_request', problems: [] });
  });

  it('should not check a bare JSON body that no operation recognises, but still reports broken JSON', () => {
    expect(checker.check('{"hello": "world"}')).toMatchObject({ status: 'no_spec_match', problems: [], match: { reason: 'body_not_recognised' } });

    const broken = checker.check('{"hello": "world",, }');

    expect(broken).toMatchObject({ status: 'no_spec_match' });
    expect(broken.problems).toMatchObject([{ type: 'invalid_json' }]);
  });
});
