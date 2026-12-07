import { describe, expect, it } from 'vitest';
import {
  checkOgcRequest,
  extractKvpExamples,
  normalizeRequestText,
  OGC_TABLE,
  parseRequest,
  type CheckResult,
  type ParsedRequest,
} from '@src/requestCheck';
import { createRules, loadRulesSlice } from './helpers';

const rules = createRules();

/** Problems of the OGC check alone, as `type:name`. */
function ogcProblems(text: string): string[] {
  const parsed = parseRequest(normalizeRequestText(text));
  if (parsed.kind !== 'request') {
    throw new Error(`not a request: ${text}`);
  }
  return (checkOgcRequest(parsed, OGC_TABLE)?.problems ?? []).map((problem) => `${problem.type}:${problem.name}`);
}

const CREDENTIAL_TYPES = new Set(['placeholder_credential', 'missing_credential']);

function nonCredentialProblems(result: CheckResult): string[] {
  return result.problems.filter((problem) => !CREDENTIAL_TYPES.has(problem.type)).map((problem) => `${problem.type}:${problem.name}`);
}

const WFS =
  '<WFS_SERVICE_URL>/wfs?service=wfs&version=2.0.0&request=GetFeature&typeNames=layer_parts:ORTHOPHOTO_BEST-OrthophotoBest&count=2&outputFormat=application/json';
const WMTS =
  '<MAP_SERVER_RASTER_URL>/wmts?service=WMTS&request=GetTile&version=1.0.0&Layer=cite&Style=default&Format=image/png&TileMatrixSet=Grid&TileMatrix=17&TileRow=4&TileCol=4';

describe('a WMTS tile index that is not a whole number', () => {
  it('should be reported as bad_type, as every documented example writes a number', () => {
    expect(ogcProblems(WMTS.replace('TileMatrix=17', 'TileMatrix=abc'))).toContain('bad_type:TileMatrix');
    expect(ogcProblems(WMTS.replace('TileRow=4', 'TileRow=x'))).toContain('bad_type:TileRow');
    expect(ogcProblems(WMTS.replace('TileCol=4', 'TileCol=<COL>'))).toEqual([]);
  });
});

describe('documented OGC examples', () => {
  const examples = extractKvpExamples(loadRulesSlice());

  it('should be 24 in the Corpus', () => {
    expect(examples.map((example) => example.service)).toEqual(expect.arrayContaining(['WMTS', 'WFS', 'CSW']));
    expect(examples).toHaveLength(24);
  });

  it.each(
    examples.map((example) => [
      `${example.service} ${example.request} on ${example.page.split('/').slice(-1)[0]} (${example.headingPath.join(' > ')})`,
      example.text,
    ])
  )('should pass the OGC check with zero problems: %s', (_name, text) => {
    expect(ogcProblems(text)).toEqual([]);
  });

  it('should pass the whole rules check too: the only findings are about the token, which the docs write as the placeholder <TOKEN>', () => {
    const results = examples.map((example) => ({ text: example.text, result: rules.check(example.text) }));

    expect(results.map(({ result }) => result.status)).toEqual(examples.map(() => 'ogc_checked'));
    expect(results.flatMap(({ text, result }) => nonCredentialProblems(result).map((problem) => `${text}: ${problem}`))).toEqual([]);
    // an example without a token (GetCapabilities of the map service) gets one added; nothing else is ever changed
    expect(results.filter(({ result }) => result.suggestion?.checked === true)).toEqual([]);
  });

  it('should pass as the docs write them, over several lines with an indented query', () => {
    const wfs = rules.check(
      `<LAYER_PARTS_QUERY_SERVICE_URL>/wfs?
    service=wfs&
    version=2.0.0&
    request=GetFeature&
    typeNames=ORTHOPHOTO_BEST-OrthophotoBest&
    sortBy=productVersion&
    outputFormat=application/json&
    token=<TOKEN>`
    );
    const wmts = rules.check(`GET request

http://cite.deegree.org/deegree-webservices-3.4-RC3/services/wmts100?
service=WMTS&
request=GetTile&
version=1.0.0&
Layer=cite&
Style=default&
Format=image/png&
TileMatrixSet=InspireCrs84Quad&
TileMatrix=17&
TileRow=4&
TileCol=4`);

    expect(wfs).toMatchObject({
      status: 'ogc_checked',
      operation: 'WFS GetFeature',
      ogc: { service: 'WFS', request: 'GetFeature', version: '2.0.0' },
    });
    expect(nonCredentialProblems(wfs)).toEqual([]);
    expect(wmts).toMatchObject({ status: 'ogc_checked', operation: 'WMTS GetTile' });
    expect(nonCredentialProblems(wmts)).toEqual([]);
  });
});

describe('OGC key-value check', () => {
  it('should accept keys in any case, older names of a parameter, and the case the docs use for values', () => {
    expect(ogcProblems(WFS.replace('typeNames', 'TYPENAMES').replace('service=', 'SERVICE=').replace('request=', 'REQUEST='))).toEqual([]);
    expect(ogcProblems(WFS.replace('typeNames', 'typename'))).toEqual([]);
    expect(ogcProblems(WFS.replace('count=2', 'maxFeatures=2'))).toEqual([]);
    expect(
      ogcProblems(WFS.replace('service=wfs', 'service=WFS').replace('GetFeature', 'getfeature').replace('application/json', 'APPLICATION/JSON'))
    ).toEqual([]);
    expect(ogcProblems(WMTS.replace('Layer=', 'layer=').replace('TileMatrixSet', 'TILEMATRIXSET').replace('service=WMTS', 'SERVICE=wmts'))).toEqual(
      []
    );
  });

  it('should note a parameter given twice under different cases', () => {
    const parsed = parseRequest(`${WFS}&COUNT=5`) as ParsedRequest;

    expect(checkOgcRequest(parsed, OGC_TABLE)?.notes).toEqual([expect.stringContaining('`COUNT` is given twice')]);
  });

  it.each([
    ['a missing required parameter', WFS.replace('typeNames=layer_parts:ORTHOPHOTO_BEST-OrthophotoBest&', ''), ['missing_required:typeNames']],
    ['a missing version (required for every WFS operation)', WFS.replace('version=2.0.0&', ''), ['missing_required:version']],
    ['a missing service', WFS.replace('service=wfs&', ''), ['missing_required:service']],
    ['a missing request', WFS.replace('request=GetFeature&', ''), ['missing_required:request']],
    ['an unknown version', WFS.replace('2.0.0', '2.1.0'), ['bad_enum:version']],
    ['a misspelt operation', WFS.replace('GetFeature', 'GetFeatur'), ['bad_enum:request']],
    ['an operation the read-only service does not provide', WFS.replace('GetFeature', 'Transaction'), ['bad_enum:request']],
    [
      'a misspelt parameter (and the required one it was meant to be)',
      WFS.replace('typeNames', 'typeNmaes'),
      ['unknown_parameter:typeNmaes', 'missing_required:typeNames'],
    ],
    ['an unknown parameter', `${WFS}&layers=a`, ['unknown_parameter:layers']],
    ['a count that is not a number', WFS.replace('count=2', 'count=two'), ['bad_type:count']],
    ['a bounding box with three coordinates', `${WFS}&bbox=1,2,3`, ['bad_format:bbox']],
    ['a bounding box that is not numbers', `${WFS}&bbox=a,b,c,d`, ['bad_format:bbox']],
    ['an output format the docs do not list', WFS.replace('application/json', 'json'), ['bad_enum:outputFormat']],
    ['a resultType the docs do not list', `${WFS}&resultType=hit`, ['bad_enum:resultType']],
    ['SERVICE for another service than the endpoint', WFS.replace('service=wfs', 'service=WMTS'), ['service_mismatch:service']],
    [
      'SERVICE for an OGC service the docs do not cover, at the WFS endpoint',
      WFS.replace('service=wfs', 'service=WMS'),
      ['service_mismatch:service'],
    ],
    ['a misspelt SERVICE', WFS.replace('service=wfs', 'service=wfts'), ['bad_enum:service']],
  ])('should report %s', (_name, text, expected) => {
    expect(ogcProblems(text)).toEqual(expected);
  });

  it('should name the closest documented spelling', () => {
    const parsed = (text: string): ParsedRequest => parseRequest(text) as ParsedRequest;
    const find = (text: string, name: string) => checkOgcRequest(parsed(text), OGC_TABLE)?.problems.find((problem) => problem.name === name);

    expect(find(WFS.replace('GetFeature', 'GetFeatur'), 'request')?.didYouMean).toBe('GetFeature');
    expect(find(WFS.replace('typeNames', 'typeNmaes'), 'typeNmaes')?.didYouMean).toBe('typeNames');
    expect(find(`${WFS}&resultType=hit`, 'resultType')?.didYouMean).toBe('hits');
    expect(find(WFS.replace('service=wfs', 'service=wfts'), 'service')?.didYouMean).toBe('WFS');
  });

  it('should word each problem with the parameter, the operation and the fix', () => {
    const problems = checkOgcRequest(
      parseRequest(WFS.replace('typeNames=layer_parts:ORTHOPHOTO_BEST-OrthophotoBest&', '').replace('2.0.0', '2.1.0')) as ParsedRequest,
      OGC_TABLE
    )?.problems;

    expect(problems?.map((problem) => problem.message)).toEqual([
      '`version=2.1.0` is not a value the docs list for WFS (`version`); the allowed values are 1.0.0, 1.1.0, 2.0.0.',
      'WFS GetFeature is missing the required parameter `typeNames` (the docs mark it as required). Older versions call it `typeName`.',
    ]);
  });

  it('should point every problem at the OGC page of the service, with the section of the operation when the docs have one', () => {
    const finding = checkOgcRequest(parseRequest(`${WFS}&layers=a`) as ParsedRequest, OGC_TABLE);

    expect(finding?.problems[0]?.source).toMatchObject({ path: '/docs/ogc/protocols/ogc-wfs', role: 'ogc_parameters' });
    expect(finding?.sources[0]).toMatchObject({ path: '/docs/ogc/protocols/ogc-wfs' });
  });

  it('should hold WMTS GetTile to the parameters every documented example has', () => {
    expect(ogcProblems(WMTS.replace('&TileRow=4&TileCol=4', ''))).toEqual(['missing_required:TileRow', 'missing_required:TileCol']);
    expect(ogcProblems(WMTS.replace('&version=1.0.0', ''))).toEqual(['missing_required:version']);
    expect(ogcProblems(WMTS.replace('1.0.0', '1.1.0'))).toEqual(['bad_enum:version']);
    expect(ogcProblems(WMTS.replace('Style=default&', ''))).toEqual(['missing_required:Style']);
    expect(ogcProblems(`${WMTS}&Time=2024`)).toEqual(['unknown_parameter:Time']);
  });

  it('should not require a version for WMTS GetCapabilities, as the docs do not give one', () => {
    expect(ogcProblems('<MAP_SERVER_RASTER_URL>/wmts?REQUEST=GetCapabilities&SERVICE=WMTS')).toEqual([]);
    expect(ogcProblems('<MAP_SERVER_RASTER_URL>/wmts?REQUEST=GetCapabilities&SERVICE=WMTS&version=1.0.0')).toEqual([]);
    expect(ogcProblems('<MAP_SERVER_RASTER_URL>/wmts?REQUEST=GetFeatureInfo&SERVICE=WMTS')).toEqual(['bad_enum:REQUEST']);
  });

  it('should check CSW against its operations table', () => {
    const csw = (query: string): string[] => ogcProblems(`<RASTER_CATALOG_SERVICE_URL>/csw?${query}`);

    expect(csw('request=GetCapabilities&service=CSW')).toEqual([]);
    expect(csw('request=GetCapabilities&service=csw&version=2.0.2')).toEqual([]);
    expect(csw('request=GetCapabilities&service=CSW&version=3.0.0')).toEqual(['bad_enum:version']);
    expect(csw('request=GetCapabilities&service=CSW&foo=1')).toEqual(['unknown_parameter:foo']);
    expect(csw('request=GetCapabilities')).toEqual(['missing_required:service']);
    expect(csw('request=Harvest&service=CSW')).toEqual(['bad_enum:request']);
    expect(csw('request=Transaction&service=CSW')).toEqual(['wrong_method:Transaction']);
    expect(csw('request=GetRecords&service=CSW&version=2.0.2&typeNames=mc:MCRasterRecord&elementSetName=full&maxRecords=5')).toEqual([]);
    expect(csw('service=CSW')).toEqual(['missing_required:request']);
  });

  it('should report a path with no query at all as missing what every OGC request needs', () => {
    expect(ogcProblems('<WFS_SERVICE_URL>/wfs')).toEqual(['missing_required:service', 'missing_required:request']);
  });

  it('should not claim requests that are not key-value requests for WMTS, WFS or CSW', () => {
    const results = [
      '<DEM-DEM-SERVING-SERVICE_URL>/geoserver/ows?service=WCS&version=2.0.1&request=GetCapabilities',
      '<MAP_SERVER_RASTER_URL>/wmts/bluemarble-1.0-OrthophotoHistory/newGrids/2/0/2.png?token=<TOKEN>',
      '<MAP_SERVER_RASTER_URL>/wmts/1.0.0/WMTSCapabilities.xml',
      '<GEOCODING_URL>/lookup/coordinates?lat=31&lon=34&target_grid=control',
    ].map((text) => rules.check(text));

    expect(results.map((result) => result.status)).not.toContain('ogc_checked');
    expect(results.map((result) => result.ogc)).toEqual([undefined, undefined, undefined, undefined]);
    expect(rules.check('<WFS_SERVICE_URL>/wfs?service=wfs&request=GetCapabilities').ogc).toBeDefined();
  });

  it('should leave a POST alone: its XML body is not a key-value request', () => {
    const parsed = parseRequest(`curl -X POST '<WFS_SERVICE_URL>/wfs?token=<TOKEN>' -H 'Content-Type: application/json' -d '{"a":1}'`);

    expect(parsed.kind).toBe('request');
    expect(checkOgcRequest(parsed as ParsedRequest, OGC_TABLE)).toBeUndefined();
  });

  it('should report on the rules result: status, operation and the OGC page as source', () => {
    const result = rules.check(`${WFS}&bbox=1,2,3`);

    expect(result).toMatchObject({
      status: 'ogc_checked',
      operation: 'WFS GetFeature',
      ogc: { service: 'WFS', request: 'GetFeature', operation: 'GetFeature', version: '2.0.0' },
    });
    expect(result.spec).toBeUndefined();
    expect(result.problems.map((problem) => problem.type)).toEqual(expect.arrayContaining(['bad_format']));
    expect(result.sources).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/docs/ogc/protocols/ogc-wfs', role: 'ogc_parameters' })])
    );
  });
});
