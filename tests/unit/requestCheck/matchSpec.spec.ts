/* eslint-disable @typescript-eslint/naming-convention -- request and spec fixtures use the services' snake_case and PascalCase names */
import { describe, expect, it } from 'vitest';
import { buildSpecIndex, matchBodySignature, matchSpec } from '@src/requestCheck';
import { miniSpec, specInputs } from './helpers';

const index = buildSpecIndex(specInputs());

describe('matchSpec', () => {
  it('should match a path on its own', () => {
    expect(matchSpec('/search/control/tiles', index)).toMatchObject({
      status: 'matched',
      specId: 'geocoding-openapi',
      template: '/search/control/tiles',
      allowedMethods: ['GET'],
    });
  });

  it.each([
    ['/api/geocoding/v2/search/control/tiles', 'geocoding-openapi'],
    ['/dem/points', 'elevation-openapi'],
    ['/a/b/c/export-tasks', 'exporter-management-openapi'],
    ['/feedback/', 'feedback-api-openapi'],
    ['/SEARCH/Control/TILES', 'geocoding-openapi'],
    ['//search//location//query', 'geocoding-openapi'],
  ])('should tolerate unknown deployment prefixes, trailing slashes and case: %s', (path, specId) => {
    expect(matchSpec(path, index)).toMatchObject({ status: 'matched', specId });
  });

  it('should capture path parameters and prefers the literal template', () => {
    expect(matchSpec('/export-tasks/12', index)).toMatchObject({ status: 'matched', template: '/export-tasks/{id}', pathParams: { id: '12' } });
    expect(matchSpec('/x/replica/latest', index)).toMatchObject({ status: 'matched', specId: 'replica-server-openapi', template: '/replica/latest' });
    expect(matchSpec('/x/replica/4ac9cb81-8d6c-425d-b808-0c868bbaa97c', index)).toMatchObject({
      template: '/replica/{replicaId}',
      pathParams: { replicaId: '4ac9cb81-8d6c-425d-b808-0c868bbaa97c' },
    });
  });

  it('should match every path template of every spec to exactly its own spec', () => {
    let templates = 0;
    for (const spec of index.specs) {
      for (const entry of spec.entries) {
        const concrete = entry.template.replace(/\{[^}]+\}/g, 'abc');
        templates += 1;

        expect(matchSpec(`/deployment${concrete}`, index), `${spec.id} ${entry.template}`).toMatchObject({
          status: 'matched',
          specId: spec.id,
          template: entry.template,
        });
      }
    }

    expect(templates).toBe(17);
  });

  it('should report no match for paths of other services', () => {
    expect(matchSpec('/wmts/1.0.0/WMTSCapabilities.xml', index)).toEqual({ status: 'none', reason: 'no_matching_path' });
    expect(matchSpec('/csw', index)).toEqual({ status: 'none', reason: 'no_matching_path' });
    expect(matchSpec(undefined, index)).toEqual({ status: 'none', reason: 'no_path' });
  });

  it('should report ambiguity, and does not check, when several specs match', () => {
    const twin = specInputs().find((spec) => spec.id === 'elevation-openapi');
    const duplicated = buildSpecIndex([...specInputs(), { ...twin!, id: 'elevation-copy-openapi' }]);

    expect(matchSpec('/points', duplicated)).toEqual({ status: 'ambiguous', specIds: ['elevation-openapi', 'elevation-copy-openapi'] });
  });

  it('should also tries the base paths of the spec servers', () => {
    const served = buildSpecIndex([
      miniSpec({
        servers: [{ url: 'https://api.example.com/v1' }, { url: '/internal/v2' }],
        paths: { '/things/{id}': { get: { responses: { 200: { description: 'ok' } } } } },
      }),
    ]);

    expect(served.specs[0]?.entries.map((entry) => entry.basePath)).toEqual(['/v1', '/internal/v2', '']);
    expect(matchSpec('/edge/v1/things/9', served)).toMatchObject({ status: 'matched', pathParams: { id: '9' } });
    expect(matchSpec('/things/9', served)).toMatchObject({ status: 'matched' });
  });

  describe('near misses', () => {
    it.each([
      ['/search/control/tile', '/search/control/tiles'],
      ['/api/export-task', '/export-tasks'],
      ['/exports-tasks/5', '/export-tasks/{id}'],
      ['/feedbak', '/feedback'],
      ['/search/contrl/items', '/search/control/items'],
      ['/lookup/coordinate', '/lookup/coordinates'],
    ])('should treat %s as a typo of %s', (path, template) => {
      expect(matchSpec(path, index)).toMatchObject({ status: 'near_match', template });
    });

    it('should not call a lone short segment or a far-off path a typo', () => {
      expect(matchSpec('/pointz', index)).toEqual({ status: 'none', reason: 'no_matching_path' });
      expect(matchSpec('/layer', index)).toEqual({ status: 'none', reason: 'no_matching_path' });
      expect(matchSpec('/geoserver/wfs', index)).toEqual({ status: 'none', reason: 'no_matching_path' });
      expect(matchSpec('/search/control/everything', index)).toEqual({ status: 'none', reason: 'no_matching_path' });
    });

    it('should not guess when two specs are equally close', () => {
      const other = miniSpec({ id: 'other-openapi', paths: { '/feedbag': { get: { responses: { 200: { description: 'ok' } } } } } });
      const both = buildSpecIndex([...specInputs(), other]);

      expect(matchSpec('/feedbak', both)).toEqual({ status: 'none', reason: 'no_matching_path' });
    });
  });
});

describe('matchBodySignature', () => {
  it('should recognise a body by its property names when exactly one operation fits', () => {
    expect(matchBodySignature({ positions: [], productType: 'DTM' }, index)).toMatchObject({
      status: 'matched',
      via: 'body_signature',
      specId: 'elevation-openapi',
      template: '/points',
      method: 'POST',
    });
    expect(matchBodySignature({ request_id: 'r', chosen_result_id: 1, user_id: 'u' }, index)).toMatchObject({
      status: 'matched',
      specId: 'feedback-api-openapi',
    });
    expect(matchBodySignature({ catalogRecordID: 'x', domain: 'DEM', webhook: [] }, index)).toMatchObject({
      status: 'matched',
      specId: 'exporter-management-openapi',
    });
  });

  it('should accept a single known key and a body with one wrong key among several known ones', () => {
    expect(matchBodySignature({ positions: [] }, index)).toMatchObject({ status: 'matched' });
    expect(matchBodySignature({ request_id: 'r', chosen_result: 1, user_id: 'u' }, index)).toMatchObject({
      status: 'matched',
      specId: 'feedback-api-openapi',
    });
  });

  it('should not match when the keys are unknown, mostly unknown, or the body is not an object', () => {
    expect(matchBodySignature({ position: [] }, index)).toEqual({ status: 'none', reason: 'body_not_recognised' });
    expect(matchBodySignature({ positions: [], a: 1, b: 2 }, index)).toEqual({ status: 'none', reason: 'body_not_recognised' });
    expect(matchBodySignature([1, 2], index)).toEqual({ status: 'none', reason: 'body_not_recognised' });
    expect(matchBodySignature({}, index)).toEqual({ status: 'none', reason: 'body_not_recognised' });
  });

  it('should report ambiguity when two operations fit equally well', () => {
    const twin = specInputs().find((spec) => spec.id === 'feedback-api-openapi');
    const duplicated = buildSpecIndex([...specInputs(), { ...twin!, id: 'feedback-copy-openapi' }]);

    expect(matchBodySignature({ request_id: 'r', chosen_result_id: 1 }, duplicated)).toEqual({
      status: 'ambiguous',
      specIds: ['feedback-api-openapi', 'feedback-copy-openapi'],
    });
  });
});
