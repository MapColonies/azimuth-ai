import { describe, expect, it } from 'vitest';
import { buildHostKnowledge, extractKvpExamples, isDocsHost, type CheckResult, type Problem } from '@src/requestCheck';
import { createRules, mergedCorpus } from './helpers';

const rules = createRules();
const TOKEN = 'token=<REDACTED>';

const HOST_TYPES = ['wrong_host', 'docs_host_as_api', 'insecure_scheme', 'missing_prefix'];

function hostProblems(result: CheckResult): Problem[] {
  return result.problems.filter((problem) => HOST_TYPES.includes(problem.type));
}

describe('what the docs say about hosts', () => {
  const knowledge = buildHostKnowledge(mergedCorpus());

  it('should name the endpoints each documented host placeholder serves', () => {
    const endpoints = (key: string): string[] => [...(knowledge.placeholders.get(key)?.endpoints.keys() ?? [])].sort();

    expect(endpoints('LAYER_PARTS_QUERY_SERVICE_URL')).toEqual(['wfs']);
    expect(endpoints('VECTOR_QUERY_SERVICE_URL')).toEqual(['wfs']);
    expect(endpoints('MAP_SERVER_RASTER_URL')).toEqual(['wmts']);
    expect(endpoints('GEOCODING_URL')).toEqual(['lookup', 'search']);
    expect(endpoints('ELEVATION_SERVICE_URL')).toEqual(['points']);
    expect(endpoints('RASTER_CATALOG_SERVICE_URL')).toEqual(['csw']);
  });

  it('should treat the hyphen and underscore spellings of one placeholder as the same host', () => {
    expect(knowledge.placeholders.has('RASTER_CATALOG_SERVICE_URL')).toBe(true);
    expect(knowledge.placeholders.has('RASTER-CATALOG-SERVICE_URL')).toBe(false);
    expect(knowledge.placeholders.get('RASTER_CATALOG_SERVICE_URL')?.endpoints.get('csw')).toBe(4);
  });

  it('should not learn anything from the generic <SERVICE_URL> of the authentication page', () => {
    expect(knowledge.placeholders.has('SERVICE_URL')).toBe(false);
  });

  it('should know the real hosts the docs show, the scheme they use, and the deployment prefix of each endpoint', () => {
    expect([...(knowledge.realHosts.get('tiles.mapcolonies.net')?.schemes ?? [])]).toEqual(['https']);
    expect([...(knowledge.realHosts.get('layer-parts.mapcolonies.net')?.endpoints ?? [])]).toEqual(['wfs']);
    expect(Object.fromEntries(knowledge.prefixes)).toEqual({
      b3dm: '/api/3d/v1',
      terrains: '/api/dem/v1',
      wfs: '/api/raster/v1',
      wmts: '/api/raster/v1',
    });
  });
});

describe('a path of one service sent to the host of another', () => {
  it('should be reported for an OpenAPI path, with the documented host placeholder of the right service', () => {
    const result = rules.check(`curl '<GEOCODING_URL>/points' -H 'x-api-key: <REDACTED>'`);

    expect(hostProblems(result)).toMatchObject([
      { type: 'wrong_host', location: 'host', name: '<GEOCODING_URL>', expected: '<ELEVATION_SERVICE_URL>' },
    ]);
    expect(hostProblems(result)[0]?.message).toContain('`/points` belongs to the');
    expect(hostProblems(result)[0]?.message).toContain(
      'which the docs write with the host <ELEVATION_SERVICE_URL>, but the request goes to <GEOCODING_URL>'
    );
    expect(hostProblems(result)[0]?.message).toContain('which the docs use for `/search`, `/lookup`');
  });

  it('should still check the request against the spec it was meant for, as if it had gone to that spec host', () => {
    const result = rules.check(`curl '<ELEVATION_SERVICE_URL>/lookup/coordinates?lat=1&lon=2&target_grid=control' -H 'x-api-key: <REDACTED>'`);
    const wrong = rules.check(`curl '<ELEVATION_SERVICE_URL>/lookup/coordinates?lat=1&lon=2&target_grid=control&x=1' -H 'x-api-key: <REDACTED>'`);

    expect(result.status).toBe('checked');
    expect(result.spec?.id).toBe('geocoding-openapi');
    expect(hostProblems(result)[0]).toMatchObject({ type: 'wrong_host', expected: '<GEOCODING_URL>' });
    expect(wrong.problems.map((problem) => `${problem.type}:${problem.name}`)).toEqual(['unknown_parameter:x', 'wrong_host:<ELEVATION_SERVICE_URL>']);
    expect(result.suggestion).toMatchObject({ checked: true, hostPlaceholder: { value: '<GEOCODING_URL>' } });
    expect(result.suggestion?.text).toContain('<GEOCODING_URL>/lookup/coordinates');
    expect(result.suggestion?.text).not.toContain('<ELEVATION_SERVICE_URL>');
  });

  it.each([
    [
      '/wfs to the raster map service',
      '<MAP_SERVER_RASTER_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities',
      '`/wfs` from <LAYER_PARTS_QUERY_SERVICE_URL>',
    ],
    ['/csw to a WFS service', '<VECTOR_QUERY_SERVICE_URL>/csw?service=CSW&request=GetCapabilities', '`/csw` from <3D_CATALOG_SERVICE_URL>'],
    [
      '/wmts to a catalog',
      '<RASTER_CATALOG_SERVICE_URL>/wmts?service=WMTS&request=GetCapabilities',
      '`/wmts` from <YOUR_MAPPROXY_URL>, <RASTER_SERVING_SERVICE_URL> or <MAP_SERVER_RASTER_URL>',
    ],
  ])('should be reported for an OGC endpoint: %s', (_name, text, expected) => {
    const result = rules.check(`${text}&${TOKEN}`);
    const problems = hostProblems(result);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ type: 'wrong_host', location: 'host' });
    expect(problems[0]?.message).toContain(expected);
    expect(problems[0]?.expected).toContain(expected.split('from ')[1]?.split(',')[0]);
  });

  it('should not be reported when the host is one the docs use for that endpoint, whichever service it is', () => {
    const texts = [
      '<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities',
      '<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities',
      '<VECTOR_QUERY_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities',
      '<RASTER-CATALOG-SERVICE_URL>/csw?service=CSW&request=GetCapabilities',
      '<MAP_SERVER_RASTER_URL>/wmts?service=WMTS&request=GetCapabilities',
      '<GEOCODING_URL>/lookup/coordinates?lat=1&lon=2&target_grid=control',
      '<ELEVATION_SERVICE_URL>/points',
    ];

    expect(texts.flatMap((text) => hostProblems(rules.check(`${text}&${TOKEN}`)).map((problem) => `${text}: ${problem.type}`))).toEqual([]);
  });

  it('should not be guessed for a host or a path the docs say nothing about', () => {
    const texts = [
      '<MY_OWN_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities',
      '<SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetCapabilities',
      '<MAP_SERVER_RASTER_URL>/somethingnew?service=wfs&version=2.0.0&request=GetCapabilities',
      'https://geo.example.org/wfs/ows?service=wfs&version=2.0.0&request=GetCapabilities',
    ];

    expect(texts.filter((text) => hostProblems(rules.check(`${text}&${TOKEN}`)).some((problem) => problem.type === 'wrong_host'))).toEqual([]);
  });

  it('should be reported for a real host the docs show for other endpoints, naming the placeholders the docs use for the endpoint', () => {
    const result = rules.check(`https://tiles.mapcolonies.net/api/raster/v1/wfs?service=WFS&version=2.0.0&request=GetCapabilities&${TOKEN}`);

    expect(hostProblems(result)).toMatchObject([{ type: 'wrong_host', name: 'tiles.mapcolonies.net' }]);
    expect(hostProblems(result)[0]?.message).toContain('The docs serve `/wfs` from <LAYER_PARTS_QUERY_SERVICE_URL>');
    expect(hostProblems(result)[0]?.message).toContain('not from tiles.mapcolonies.net, which they use for `/b3dm`, `/terrains`');
    expect(hostProblems(result)[0]?.source).toMatchObject({ role: 'host', path: expect.stringMatching(/^\/docs\//) as string });
    expect(result.sources).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'host' })]));
  });
});

describe('the docs site used as an API host', () => {
  const GEO_PATH = 'docs/MapColonies/vector/Services/geocoding/lookup/coordinates?lat=31.7&lon=34.8&target_grid=control';

  it('should be reported for a curl command, with the placeholder of the service the path belongs to', () => {
    const result = rules.check(`curl 'https://mapcolonies.github.io/developer-portal/${GEO_PATH}' -H 'x-api-key: <REDACTED>'`);

    expect(hostProblems(result)).toEqual([
      expect.objectContaining({
        type: 'docs_host_as_api',
        location: 'host',
        name: 'mapcolonies.github.io',
        expected: 'the host of the service itself, written in the docs as <GEOCODING_URL>',
        message:
          '`mapcolonies.github.io` serves the documentation pages, not the API. Send API requests to the host of the service itself (the docs write it as <GEOCODING_URL>).',
      }),
    ]);
    expect(result.status).toBe('checked');
    expect(result.spec?.id).toBe('geocoding-openapi');
  });

  it('should be reported for a bare URL whose path is an endpoint of a spec, and for an OGC request', () => {
    const bare = rules.check(`https://mapcolonies.github.io/${GEO_PATH.split('geocoding/')[1]}`);
    const ogc = rules.check(`curl 'https://mapcolonies.github.io/developer-portal/wfs?service=WFS&version=2.0.0&request=GetCapabilities&${TOKEN}'`);

    expect(hostProblems(bare)[0]).toMatchObject({ type: 'docs_host_as_api' });
    expect(hostProblems(bare)[0]?.expected).toContain('<GEOCODING_URL>');
    expect(hostProblems(ogc)[0]).toMatchObject({ type: 'docs_host_as_api' });
    expect(hostProblems(ogc)[0]?.expected).toContain('<SERVICE_URL>');
    expect(ogc.status).toBe('ogc_checked');
  });

  it('should be reported for the portal host of the configuration, not only for github.io', () => {
    const custom = createRules({ docsHosts: ['developer-portal.mapcolonies.net'] });

    expect(hostProblems(custom.check(`curl https://developer-portal.mapcolonies.net/${GEO_PATH.split('geocoding/')[1]}`))[0]).toMatchObject({
      type: 'docs_host_as_api',
    });
    expect(hostProblems(rules.check(`curl https://developer-portal.mapcolonies.net/${GEO_PATH.split('geocoding/')[1]}`))).toEqual([]);
    expect(isDocsHost('developer-portal.mapcolonies.net:443', ['developer-portal.mapcolonies.net'])).toBe(true);
    expect(isDocsHost('mapcolonies.github.io')).toBe(true);
    expect(isDocsHost('foo.github.io')).toBe(true);
    expect(isDocsHost('github.io.evil.com')).toBe(false);
    expect(isDocsHost('geocoding.mapcolonies.net')).toBe(false);
  });

  it('should not be reported for a link to a docs page', () => {
    const texts = [
      'See https://mapcolonies.github.io/developer-portal/docs/MapColonies/authentication for details',
      'The page https://mapcolonies.github.io/developer-portal/docs/MapColonies/vector/Services/geocoding/info explains it',
      'I read https://mapcolonies.github.io/developer-portal/docs/ogc/protocols/ogc-wfs and tried it',
    ];
    const results = texts.map((text) => rules.check(text));

    expect(results.flatMap((result) => hostProblems(result))).toEqual([]);
    expect(results.map((result) => result.status)).toEqual(['no_request', 'no_request', 'no_request']);
  });
});

describe('http where the docs show https', () => {
  const WFS = (scheme: string): string =>
    `${scheme}://layer-parts.mapcolonies.net/api/raster/v1/wfs?service=WFS&version=2.0.0&request=GetCapabilities&${TOKEN}`;

  it('should be reported for a host the docs show over https', () => {
    expect(hostProblems(rules.check(WFS('http')))).toEqual([
      expect.objectContaining({
        type: 'insecure_scheme',
        location: 'url',
        name: 'scheme',
        expected: 'https',
        actual: 'http',
        message: 'The docs show layer-parts.mapcolonies.net over https, but the request uses http.',
      }),
    ]);
    expect(hostProblems(rules.check(WFS('https')))).toEqual([]);
  });

  it('should not be reported for hosts the docs say nothing about, or show over http (the CSW example uses localhost)', () => {
    expect(hostProblems(rules.check(`http://geo.example.org/api/raster/v1/wfs?service=WFS&version=2.0.0&request=GetCapabilities&${TOKEN}`))).toEqual(
      []
    );
    expect(hostProblems(rules.check(`http://localhost:8080/csw?request=GetCapabilities&service=CSW&${TOKEN}`))).toEqual([]);
  });
});

describe('a missing deployment prefix', () => {
  it('should be reported for a real host when the docs show the endpoint under /api/<area>/v<n>', () => {
    const result = rules.check(`https://layer-parts.mapcolonies.net/wfs?service=WFS&version=2.0.0&request=GetCapabilities&${TOKEN}`);

    expect(hostProblems(result)).toEqual([
      expect.objectContaining({
        type: 'missing_prefix',
        location: 'path',
        name: '/wfs',
        expected: '/api/raster/v1/wfs',
        actual: '/wfs',
      }),
    ]);
    expect(hostProblems(result)[0]?.message).toBe(
      'The docs show `/wfs` under the deployment prefix `/api/raster/v1` (`/api/raster/v1/wfs`), but the request path `/wfs` has no prefix. In the docs the request is written <LAYER_PARTS_QUERY_SERVICE_URL>/wfs.'
    );
  });

  it('should be reported for a WMTS endpoint of a real host the docs show, and name the placeholder the docs write in front of it', () => {
    const result = rules.check(`curl 'https://maps/wmts?SERVICE=WMTS&REQUEST=GetCapabilities' -H 'x-api-key: <REDACTED>'`);

    expect(hostProblems(result)[0]).toMatchObject({ type: 'missing_prefix', expected: '/api/raster/v1/wmts' });
    expect(hostProblems(result)[0]?.message).toContain('In the docs the request is written <YOUR_MAPPROXY_URL>/wmts.');
  });

  it('should not be reported for a host the docs do not know: an on-premises address or a gateway of the customer', () => {
    const texts = [
      `https://zeta-internal.corp.example:8443/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=a:b&${TOKEN}`,
      `http://10.0.0.5/wmts?SERVICE=WMTS&REQUEST=GetCapabilities&${TOKEN}`,
    ];

    expect(texts.map((text) => hostProblems(rules.check(text)).map((problem) => problem.type))).toEqual([[], []]);
  });

  it('should not be reported with the prefix, on a placeholder host, on localhost, or for an endpoint the docs show without one', () => {
    const texts = [
      `https://maps.example.org/api/raster/v1/wmts?SERVICE=WMTS&REQUEST=GetCapabilities&${TOKEN}`,
      `<MAP_SERVER_RASTER_URL>/wmts?SERVICE=WMTS&REQUEST=GetCapabilities&${TOKEN}`,
      `http://localhost:8080/wmts?SERVICE=WMTS&REQUEST=GetCapabilities&${TOKEN}`,
      `https://maps.example.org/csw?request=GetCapabilities&service=CSW&${TOKEN}`,
    ];

    expect(texts.filter((text) => hostProblems(rules.check(text)).some((problem) => problem.type === 'missing_prefix'))).toEqual([]);
  });
});

describe('documented requests', () => {
  it('should raise no host problem at all: every host and prefix the docs write is one the rules accept', () => {
    const found = extractKvpExamples(mergedCorpus()).flatMap((example) =>
      hostProblems(rules.check(example.text)).map((problem) => `${example.text}: ${problem.type}`)
    );

    expect(found).toEqual([]);
  });
});
