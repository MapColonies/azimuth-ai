import { describe, expect, it } from 'vitest';
import { checkOgcRequest, extractKvpExamples, OGC_TABLE, parseRequest, type CheckResult, type ParsedRequest } from '@src/requestCheck';
import { createRules, mergedCorpus } from './helpers';

const rules = createRules();
const LAYER = 'layer_parts:ORTHOPHOTO_BEST-OrthophotoBest';

/** The suggestion goes through the OGC check like any request: same service and operation, zero problems. */
function expectPassesOgcCheck(result: CheckResult, operation: string): void {
  const parsed = parseRequest(result.suggestion?.text ?? '') as ParsedRequest;
  const again = checkOgcRequest(parsed, OGC_TABLE);

  expect(again?.problems).toEqual([]);
  expect(again?.service.service).toBe(result.ogc?.service);
  expect(again?.operation?.name).toBe(operation);
}

describe('Suggested request for an OGC service', () => {
  it('should be built from a documented example, keep the layer of the API Consumer, and be flagged not checked', () => {
    const result = rules.check(
      `https://geo.internal.corp:8443/wfs?service=WFS&version=2.0.0&request=GetFeture&typeNames=${LAYER}&count=5&token=<REDACTED>`
    );

    expect(result.status).toBe('ogc_checked');
    expect(result.suggestion).toMatchObject({
      shape: 'url',
      checked: false,
      hostPlaceholder: { value: '<WFS_SERVICE_URL>', source: 'docs' },
      basedOn: { role: 'documented_example' },
    });
    expect(result.suggestion?.basedOn?.path.startsWith('/docs/')).toBe(true);
    expect(result.suggestion?.text).toBe(
      `<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=${LAYER}&count=5&token=<TOKEN>`
    );
    expect(result.suggestion?.changes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^built from the documented WFS GetFeature example on \/docs\//),
        'kept your value for `typeNames`',
        'kept your value for `count`',
        expect.stringMatching(/^left out `.*` of the example, which you did not use and the docs do not require$/),
        'credentials are sent as `token=<TOKEN>`',
        'host is the documented <WFS_SERVICE_URL>',
      ])
    );

    expectPassesOgcCheck(result, 'GetFeature');
  });

  it('should replace values the check rejects with the documented ones, and drop what the docs do not list', () => {
    const result = rules.check(
      `<VECTOR_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=buildings&count=lots&foo=1&bbox=1,2,3&token=<REDACTED>`
    );
    const text = result.suggestion?.text ?? '';

    expect(text).toContain('typeNames=buildings');
    expect(text).not.toContain('lots');
    expect(text).not.toContain('foo');
    expect(text).not.toContain('bbox=1,2,3');
    expect(result.suggestion?.changes).toEqual(
      expect.arrayContaining([
        'replaced your value of `count` with the documented one',
        'removed `foo`, which the docs do not list for WFS GetFeature',
      ])
    );

    expectPassesOgcCheck(result, 'GetFeature');
  });

  it('should keep the host of the docs that the API Consumer used, when the docs use it for the endpoint', () => {
    const result = rules.check(`<VECTOR_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=buildings&bbox=1,2,3`);

    expect(result.suggestion?.hostPlaceholder?.value).toBe('<VECTOR_QUERY_SERVICE_URL>');
    expect(result.suggestion?.text.startsWith('<VECTOR_QUERY_SERVICE_URL>/wfs?')).toBe(true);
  });

  it('should fix the host: a documented placeholder replaces the wrong one', () => {
    const result = rules.check(`GET <MAP_SERVER_RASTER_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities&token=<REDACTED>`);

    expect(result.problems.map((problem) => problem.type)).toEqual(['wrong_host']);
    expect(result.suggestion?.text).toBe('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities&token=<TOKEN>');
    expect(result.suggestion?.checked).toBe(false);
  });

  it('should add the token when it is missing and replace a placeholder token, never copying a credential', () => {
    const missing = rules.check('<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities');
    const placeholder = rules.check('<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities&token=YOUR_TOKEN');

    expect(missing.suggestion?.text).toBe('<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities&token=<TOKEN>');
    expect(placeholder.suggestion?.text).toBe(missing.suggestion?.text);
    expect(placeholder.suggestion?.text).not.toContain('YOUR_TOKEN');
  });

  it('should take the placeholder asked for as the token', () => {
    const custom = createRules({ tokenPlaceholder: '<API_TOKEN>' });

    expect(custom.check('<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities').suggestion?.text).toContain(
      'token=<API_TOKEN>'
    );
  });

  it('should use placeholders, not the values of a third-party example, for the tile coordinates', () => {
    const result = rules.check('https://geo.internal.corp/wmts?service=WMTS&request=GetTile&Layer=ortho');

    expect(result.suggestion?.text).not.toMatch(/cite|deegree|InspireCrs84Quad|TileMatrix=17/i);
    expect(result.suggestion?.text).toContain('TileMatrixSet=<TILE_MATRIX_SET>&TileMatrix=<TILE_MATRIX>&TileRow=<TILE_ROW>&TileCol=<TILE_COL>');
    expect(result.suggestion?.checked).toBe(false);
  });

  it('should be a curl command when the API Consumer sent one', () => {
    const result = rules.check(
      `curl 'https://geo.internal.corp:8443/wmts?SERVICE=WMTS&REQUEST=GetTile&Layer=ortho&TileMatrixSet=g&TileMatrix=2' -H 'x-api-key: <REDACTED>'`
    );

    expect(result.suggestion).toMatchObject({ shape: 'curl', checked: false });
    expect(result.suggestion?.text).toBe(
      `curl --location '<SERVICE_URL>/wmts?service=WMTS&request=GetTile&version=1.0.0&Layer=ortho&Style=default&Format=image/png&TileMatrixSet=g&TileMatrix=2&TileRow=<TILE_ROW>&TileCol=<TILE_COL>&token=<TOKEN>'`
    );

    expectPassesOgcCheck(result, 'GetTile');
  });

  it('should use the host the wrong_host problem names when the docs name more than one host for the endpoint', () => {
    const result = rules.check('<VECTOR_QUERY_SERVICE_URL>/csw?service=CSW&request=GetCapabilities&token=<REDACTED>');
    const named = result.problems.find((problem) => problem.type === 'wrong_host')?.expected.split(' or ') ?? [];

    expect(named.length).toBeGreaterThan(0);
    expect(result.suggestion).toMatchObject({ checked: false, hostPlaceholder: { source: 'docs' } });
    expect(named).toContain(result.suggestion?.hostPlaceholder?.value);
    expect(result.suggestion?.text).toBe(`${named[0]}/csw?request=GetCapabilities&service=CSW&token=<TOKEN>`);
  });

  it('should correct the operation the API Consumer misspelt, from that operation example', () => {
    const result = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=DescribeFeatureTyp&typeNames=ns:layer&token=<REDACTED>');

    expect(result.problems.map((problem) => problem.type)).toEqual(['bad_enum']);
    expect(result.suggestion?.text).toBe(
      '<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=DescribeFeatureType&typeNames=ns:layer&token=<TOKEN>'
    );
  });

  it('should never be offered for an operation the docs show no example of', () => {
    const csw = rules.check('<RASTER_CATALOG_SERVICE_URL>/csw?service=CSW&request=GetRecords&version=2.0.2');
    const infoRequest = rules.check('<MAP_SERVER_RASTER_URL>/wmts?service=WMTS&request=GetFeatureInfo&token=<REDACTED>');
    const transaction = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=Transaction&token=<REDACTED>');
    const noRequest = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&token=<REDACTED>');

    expect(csw.problems.map((problem) => problem.type)).toEqual(['missing_credential']);
    expect(csw.suggestion).toBeUndefined();
    expect(csw.noSuggestion).toMatchObject({
      reason: 'no_example',
      explanation: 'The docs have no CSW GetRecords example to build a corrected request from, so none is offered.',
    });

    for (const result of [infoRequest, transaction, noRequest]) {
      expect(result.suggestion).toBeUndefined();
      expect(result.noSuggestion?.reason).toBe('cannot_repair');
    }
  });

  it('should not be offered for a request that passes', () => {
    const result = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities&token=<REDACTED>');

    expect(result.problems).toEqual([]);
    expect(result.suggestion).toBeUndefined();
    expect(result.noSuggestion).toBeUndefined();
  });

  it('should be flagged checked for a spec-checked request and not checked for a documented example, so the answer labels each correctly', () => {
    const spec = rules.check(`curl '<GEOCODING_URL>/lookup/coordinates?lat=31.7&lon=34.8&target_grid=control'`);
    const ogc = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities');

    expect(spec.status).toBe('checked');
    expect(spec.suggestion?.checked).toBe(true);
    expect(ogc.status).toBe('ogc_checked');
    expect(ogc.suggestion?.checked).toBe(false);
    expect(ogc.spec).toBeUndefined();
  });

  it('should cite the documented example among the sources, beside the OGC page', () => {
    const result = rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeture&typeNames=a:b');

    expect(result.sources?.map((source) => `${source.role}:${source.path}`)).toEqual([
      'ogc_parameters:/docs/ogc/protocols/ogc-wfs',
      'authentication:/docs/MapColonies/authentication',
      expect.stringMatching(/^documented_example:\/docs\//),
    ]);
  });
});

describe('Suggested request: host, values and service mismatch', () => {
  const TILE = 'service=WMTS&request=GetTile&version=1.0.0&layer=a&style=default&format=image/png&TileMatrixSet=EPSG:4326';

  it('should keep the documented host placeholder the API Consumer wrote for a WMTS GetTile', () => {
    const result = rules.check(`<RASTER_SERVING_SERVICE_URL>/wmts?${TILE}&TileMatrix=17&TileRow=1&TileCol=2`);

    expect(result.suggestion?.hostPlaceholder?.value).toBe('<RASTER_SERVING_SERVICE_URL>');
    expect(result.suggestion?.text.startsWith('<RASTER_SERVING_SERVICE_URL>/wmts?')).toBe(true);
    expect(result.suggestion?.changes.join(' ')).not.toContain('host is the documented');
  });

  it('should not keep a value that is not a whole number for a parameter whose example value is one', () => {
    const result = rules.check(`<RASTER_SERVING_SERVICE_URL>/wmts?${TILE}&TileMatrix=abc&TileRow=1&TileCol=2&token=<TOKEN>`);

    expect(result.suggestion?.text).not.toContain('TileMatrix=abc');
    // the only example is a third-party one (cite.deegree.org): its data is not offered as a value, a placeholder is
    expect(result.suggestion?.text).toContain('TileMatrix=<TILE_MATRIX>');
    expect(result.suggestion?.changes).toEqual(expect.arrayContaining([expect.stringContaining('replaced your value of `TileMatrix`')]));
  });

  it('should use the host the wrong_host problem names, and not offer a suggestion that repeats the request', () => {
    const result = rules.check('<VECTOR_QUERY_SERVICE_URL>/wmts?service=WMTS&request=GetCapabilities&token=<REDACTED>');
    const problem = result.problems.find((candidate) => candidate.type === 'wrong_host');

    expect(problem).toBeDefined();

    const hosts = (problem?.expected ?? '').split(' or ');

    expect(hosts).toContain(result.suggestion?.hostPlaceholder?.value);
  });

  it('should return no suggestion when a pasted documented example is the suggestion itself', () => {
    const result = rules.check(`<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=${LAYER}&count=5&token=<TOKEN>`);

    expect(result.suggestion).toBeUndefined();
    expect(result.problems.map((problem) => problem.type)).toContain('placeholder_credential');
    expect(result.noSuggestion?.reason).toBe('no_problems');
  });

  it('should not echo a credential that was left in brackets when the same value is written bare in another parameter', () => {
    const result = rules.check(
      '<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=Q9w8E7r6T5y4&count=x&token=<Q9w8E7r6T5y4>'
    );

    expect(result.suggestion?.text ?? '').not.toContain('Q9w8E7r6T5y4');
  });

  it('should repair a SERVICE that disagrees with the endpoint, using the operation the request names', () => {
    const result = rules.check('<WFS_SERVICE_URL>/wfs?service=wms&request=GetFeature&typeNames=a:b&token=<TOKEN>');

    expect(result.problems.map((problem) => problem.type)).toContain('service_mismatch');
    expect(result.ogc).toMatchObject({ service: 'WFS', request: 'GetFeature', operation: 'GetFeature' });
    expect(result.noSuggestion).toBeUndefined();
    expect(result.suggestion?.text).toMatch(/^<WFS_SERVICE_URL>\/wfs\?service=wfs&.*request=GetFeature/);
    expect(result.suggestion?.checked).toBe(false);
  });

  it('should explain a mismatch whose operation does not exist for the endpoint service without calling a known operation unknown', () => {
    const result = rules.check('<WFS_SERVICE_URL>/wfs?service=wms&request=GetMap&layers=a&token=<TOKEN>');

    expect(result.problems.map((problem) => problem.type)).toContain('service_mismatch');
    expect(result.suggestion).toBeUndefined();
    expect(result.noSuggestion?.reason).toBe('cannot_repair');
    expect(result.noSuggestion?.explanation).toContain('GetMap');
  });
});

describe('every suggestion', () => {
  // each sweep checks every documented example with several hosts and credentials: under a second alone, past 5 s on a busy machine
  const SWEEP_TIMEOUT_MS = 60_000;
  const SECRETS = ['SuperSecretToken123', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'];
  const HOSTS = [
    'https://geo.internal.corp:8443',
    'http://10.20.30.40:8080',
    'https://tiles.mapcolonies.net/api/raster/v1',
    'https://mapcolonies.github.io/developer-portal',
  ];
  const examples = extractKvpExamples(mergedCorpus());

  /** The documented examples with a typo, a wrong value, an unknown parameter, the consumer's host and credentials in every place a request holds one. */
  function variants(): { name: string; text: string; secrets: string[] }[] {
    const found: { name: string; text: string; secrets: string[] }[] = [];
    for (const example of examples) {
      const query = example.params.map((param) => `${param.name}=${param.value}`).join('&');
      const endpoint = example.path.split('/').pop() ?? '';
      for (const host of HOSTS) {
        for (const secret of SECRETS) {
          const label = `${example.service} ${example.request} on ${host}`;
          const base = `${host}/${endpoint}?${query}`;
          found.push({ name: `${label}, token in the query`, text: `${base}&token=${secret}`, secrets: [secret, host.replace(/^https?:\/\//, '')] });
          found.push({
            name: `${label}, token in a header`,
            text: `curl '${base}' -H 'x-api-key: ${secret}'`,
            secrets: [secret, host.replace(/^https?:\/\//, '')],
          });
          found.push({
            name: `${label}, redacted token and a typo`,
            text: `${base.replace(/request=/i, 'request=X').replace(example.request, example.request.slice(0, -1))}&token=<REDACTED>`,
            secrets: [host.replace(/^https?:\/\//, '')],
          });
          found.push({
            name: `${label}, an unknown parameter and a removed credential in a value`,
            text: `${base}&layers=<REDACTED>&foo=${secret}`,
            secrets: [secret, host.replace(/^https?:\/\//, '')],
          });
        }
      }
    }
    return found;
  }

  it('should carry no credential, no <REDACTED> and no host of the API Consumer, whatever the request', { timeout: SWEEP_TIMEOUT_MS }, () => {
    const all = variants();
    const withSuggestions = all.flatMap(({ name, text, secrets }) => {
      const result = rules.check(text);
      return result.suggestion === undefined ? [] : [{ name, secrets, result, suggestion: result.suggestion.text }];
    });
    const leaks = withSuggestions.flatMap(({ name, secrets, suggestion }) => [
      ...(suggestion.includes('<REDACTED>') ? [`${name}: <REDACTED>`] : []),
      ...secrets.filter((secret) => suggestion.toLowerCase().includes(secret.toLowerCase())).map((secret) => `${name}: ${secret}`),
    ]);

    expect(all).toHaveLength(examples.length * HOSTS.length * SECRETS.length * 4);
    expect(withSuggestions.length).toBeGreaterThan(all.length / 2);
    expect(leaks).toEqual([]);
    expect(withSuggestions.filter(({ suggestion }) => !/token=<TOKEN>/.test(suggestion)).map(({ name }) => name)).toEqual([]);
    // an example is not checked against a spec: every suggestion of an OGC request says so, every other one is checked
    expect(
      withSuggestions.filter(({ result }) => (result.suggestion?.checked ?? true) === (result.status === 'ogc_checked')).map(({ name }) => name)
    ).toEqual([]);
  });

  it('should pass the OGC check itself, and carry the documented host placeholder', { timeout: SWEEP_TIMEOUT_MS }, () => {
    const suggested = variants().flatMap(({ name, text }) => {
      const result = rules.check(text);
      return result.suggestion === undefined || result.status !== 'ogc_checked' ? [] : [{ name, suggestion: result.suggestion }];
    });
    const failures = suggested.flatMap(({ name, suggestion }) => {
      const parsed = parseRequest(suggestion.text);
      const problems = parsed.kind === 'request' ? (checkOgcRequest(parsed, OGC_TABLE)?.problems ?? []) : [{ type: 'not_a_request' }];
      const host = suggestion.hostPlaceholder?.value ?? '';
      return [
        ...problems.map((problem) => `${name}: ${problem.type}`),
        ...(suggestion.text.includes(`${host}/`) && /^<[A-Z0-9_-]+>$/.test(host) ? [] : [`${name}: host ${host}`]),
      ];
    });

    expect(suggested.length).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  });

  it('should hold for a value of the API Consumer that is a credential or a URL: those are never echoed', () => {
    const result = rules.check(
      `<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=${SECRETS[1]}&featureId=https://geo.internal.corp:8443/x&sortBy=<REDACTED>&token=<TOKEN>`
    );
    const text = result.suggestion?.text ?? '';

    expect(text).not.toContain(SECRETS[1]);
    expect(text).not.toContain('geo.internal.corp');
    expect(text).not.toContain('<REDACTED>');
    expect(result.suggestion?.text).toMatch(/typeNames=/);
  });
});
