/* eslint-disable @typescript-eslint/naming-convention -- request and spec fixtures use the services' snake_case and PascalCase names */
import { describe, expect, it } from 'vitest';
import { parseRequest, type ParsedRequest } from '@src/requestCheck';

function parsed(text: string): ParsedRequest {
  const result = parseRequest(text);
  if (result.kind !== 'request') {
    throw new Error(`expected a request, got ${JSON.stringify(result)}`);
  }
  return result;
}

describe('parseRequest', () => {
  describe('raw URLs', () => {
    it('should read an absolute URL with a query', () => {
      const request = parsed('why does https://geo.example.com/api/v2/search/location/query?query=school&limit=3 fail?');

      expect(request).toMatchObject({ shape: 'url', host: 'geo.example.com', path: '/api/v2/search/location/query' });
      expect(request.query).toEqual([
        { name: 'query', value: 'school' },
        { name: 'limit', value: '3' },
      ]);
      expect(request.method).toBeUndefined();
    });

    it('should read a docs-style placeholder host and keeps <TOKEN> readable', () => {
      const request = parsed('<GEOCODING_URL>/lookup/coordinates?lat=1&lon=2&target_grid=control&token=<TOKEN>');

      expect(request).toMatchObject({ shape: 'url', host: '<GEOCODING_URL>', path: '/lookup/coordinates' });
      expect(request.query.at(-1)).toEqual({ name: 'token', value: '<TOKEN>' });
    });

    it('should read a bare path with a query and a leading method', () => {
      const request = parsed('GET /search/control/tiles?tile=RIT');

      expect(request).toMatchObject({ shape: 'url', method: 'GET', path: '/search/control/tiles' });
      expect(request.host).toBeUndefined();
    });

    it('should decode percent-encoded values, including a JSON geo_context', () => {
      const request = parsed('/search/location/query?query=school&geo_context=%7B%22bbox%22%3A%20%5B1%2C2%2C3%2C4%5D%7D');

      expect(request.query[1]).toEqual({ name: 'geo_context', value: '{"bbox": [1,2,3,4]}' });
    });

    it('should keep an unencoded JSON value inside the URL together', () => {
      const request = parsed('<GEOCODING_URL>/search/location/query?query=school&geo_context={"bbox": [1, 2, 3, 4]}&limit=2');

      expect(request.query.map((param) => param.name)).toEqual(['query', 'geo_context', 'limit']);
      expect(request.body).toBeUndefined();
    });

    it('should strip trailing punctuation and markdown from the URL', () => {
      expect(parsed('see (https://x.example.com/points).').path).toBe('/points');
      expect(parsed('[link](https://x.example.com/layers?token=<REDACTED>)').query).toEqual([{ name: 'token', value: '<REDACTED>' }]);
    });

    it('should ignore links to the docs themselves', () => {
      expect(parseRequest('I read https://mapcolonies.github.io/developer-portal/docs/MapColonies/auth and it is unclear')).toEqual({ kind: 'none' });
    });

    it('should skip URLs inside tag attributes and read the URL after them', () => {
      const request = parsed(
        '<img src="https://cdn.example.com/a.png"> and <img src="https://cdn.example.com/b.png"> but https://geo.example.com/points?x=1 fails'
      );

      expect(request).toMatchObject({ host: 'geo.example.com', path: '/points' });
    });

    // The URL starts `distance` characters after the `<` of an unclosed tag.
    const afterUnclosedTag = (distance: number): string => `<a ${'a'.repeat(distance - 4)} https://geo.example.com/points?x=1`;

    it('should read a URL more than 5000 characters after an unclosed tag as the request', () => {
      expect(parsed(afterUnclosedTag(5001))).toMatchObject({ host: 'geo.example.com', path: '/points' });
    });

    it('should skip a URL up to 5000 characters after an unclosed tag as an attribute value', () => {
      expect(parseRequest(afterUnclosedTag(5000))).toEqual({ kind: 'none' });
    });

    it('should read a URL after a less-than sign in prose that opens no tag', () => {
      expect(parsed('if x < 5 then https://geo.example.com/points?x=1 fails')).toMatchObject({ host: 'geo.example.com', path: '/points' });
    });

    it('should return none for a message without a request', () => {
      expect(parseRequest('How do I get a token for the elevation service?')).toEqual({ kind: 'none' });
    });

    it('should read a URL followed by a JSON body as one request', () => {
      const request = parsed('POST <ELEVATION_SERVICE_URL>/points\n{"positions": [{"longitude": 35, "latitude": 32}]}');

      expect(request).toMatchObject({ shape: 'url', method: 'POST', path: '/points' });
      expect(request.body?.json).toEqual({ positions: [{ longitude: 35, latitude: 32 }] });
    });

    it('should not take a url field inside a JSON body for the request URL', () => {
      const request = parsed('{"catalogRecordID": "x", "webhook": [{"events": ["TASK_FAILED"], "url": "https://webhook.com"}]}');

      expect(request.shape).toBe('json');
    });
  });

  describe('curl', () => {
    it('should read method, URL, headers and a --data body', () => {
      const request = parsed(`curl --location --request POST 'https://dem.example.com/elevation/points?token=<REDACTED>' \\
--header 'Content-Type: application/json' \\
--header 'x-api-key: <REDACTED>' \\
--data '{"positions": [{"longitude": 35.2, "latitude": 32.4}], "productType": "MIXED"}'`);

      expect(request).toMatchObject({ shape: 'curl', method: 'POST', host: 'dem.example.com', path: '/elevation/points' });
      expect(request.headers).toEqual([
        { name: 'Content-Type', value: 'application/json' },
        { name: 'x-api-key', value: '<REDACTED>' },
      ]);
      expect(request.body?.json).toEqual({ positions: [{ longitude: 35.2, latitude: 32.4 }], productType: 'MIXED' });
      expect(request.body?.contentType).toBe('application/json');
    });

    it('should infer GET without a body and POST with one', () => {
      expect(parsed("curl 'https://x.example.com/layers'")).toMatchObject({ method: 'GET', methodInferred: true });
      expect(parsed(`curl https://x.example.com/feedback -d '{"a": 1}'`)).toMatchObject({ method: 'POST', methodInferred: true });
    });

    it.each([
      ['--data-raw', `curl -X POST https://x.example.com/points --data-raw '{"a": 1}'`],
      ['-d', `curl -XPOST https://x.example.com/points -d '{"a": 1}'`],
      ['--data-binary', `curl -X POST https://x.example.com/points --data-binary '{"a": 1}'`],
      ['--json', `curl https://x.example.com/points --json '{"a": 1}'`],
      ['double quotes with escapes', `curl -X POST "https://x.example.com/points" -d "{\\"a\\": 1}"`],
      ['an ANSI-C string', `curl -X POST https://x.example.com/points -d $'{"a": 1}'`],
    ])('should read a JSON body given with %s', (_, command) => {
      const request = parsed(command);

      expect(request.method).toBe('POST');
      expect(request.body?.json).toEqual({ a: 1 });
    });

    it('should treat --json as JSON content', () => {
      expect(parsed(`curl https://x.example.com/points --json '{"a": 1}'`).body?.contentType).toBe('application/json');
    });

    it('should handle a multi-line body inside quotes and a Windows caret continuation', () => {
      const request =
        parsed(`curl -X POST ^\r\n  https://x.example.com/feedback ^\r\n  -H "Content-Type: application/json" ^\r\n  -d "{\\"request_id\\": \\"r\\",
 \\"user_id\\": \\"u\\"}"`);

      expect(request).toMatchObject({ method: 'POST', path: '/feedback' });
      expect(request.body?.json).toEqual({ request_id: 'r', user_id: 'u' });
    });

    it('should read combined short flags and attached header values', () => {
      const request = parsed(`curl -sSL -H'x-api-key: <REDACTED>' 'https://x.example.com/layers'`);

      expect(request.headers).toEqual([{ name: 'x-api-key', value: '<REDACTED>' }]);
      expect(request.path).toBe('/layers');
    });

    it('should move -G data into the query', () => {
      const request = parsed(`curl -G https://x.example.com/search/query -d 'query=school' -d 'limit=2'`);

      expect(request.method).toBe('GET');
      expect(request.query).toEqual([
        { name: 'query', value: 'school' },
        { name: 'limit', value: '2' },
      ]);
    });

    it('should stop at a pipe and ignores the prompt prefix and a closing fence', () => {
      const request = parsed('```bash\n$ curl -s "https://x.example.com/layers?token=<REDACTED>" | jq .\n```');

      expect(request).toMatchObject({ shape: 'curl', path: '/layers' });
    });

    it('should mark a body read from a file', () => {
      const request = parsed('curl -X POST https://x.example.com/points -d @body.json');

      expect(request.body).toMatchObject({ fromFile: true });
    });

    it('should keep a body that is not valid JSON, with the reason, and offers a repaired version', () => {
      const request = parsed(`curl -X POST https://x.example.com/points -H 'Content-Type: application/json' -d '{"positions": [], }'`);

      expect(request.body?.json).toBeUndefined();
      expect(request.body?.jsonError).toMatch(/JSON/);
      expect(request.body?.repairedJson).toEqual({ positions: [] });
    });

    it('should fall through when the word curl is just prose', () => {
      expect(parseRequest('I tried curl and got a 404 for https://x.example.com/points')).toMatchObject({ shape: 'url', path: '/points' });
    });
  });

  describe('JSON bodies', () => {
    it('should read a fenced JSON body', () => {
      const request = parsed('my body:\n```json\n{\n  "request_id": "abc",\n  "chosen_result_id": 3\n}\n```\nwhy 400?');

      expect(request).toMatchObject({ shape: 'json' });
      expect(request.body?.json).toEqual({ request_id: 'abc', chosen_result_id: 3 });
    });

    it('should read a bare JSON body and an array body', () => {
      expect(parsed('{"positions": []}').body?.json).toEqual({ positions: [] });
      expect(parsed('[{"a": 1}]').body?.json).toEqual([{ a: 1 }]);
    });

    it('should accept a bare <REDACTED> value inside the JSON', () => {
      const request = parsed('{"user_id": <REDACTED>, "request_id": "r"}');

      expect(request.body?.json).toEqual({ user_id: '<REDACTED>', request_id: 'r' });
      expect(request.body?.jsonError).toBeUndefined();
    });

    it('should repair JavaScript-style objects but reports that the JSON was invalid', () => {
      const request = parsed(`{ positions: [{ longitude: 35, latitude: 32, }], productType: 'DTM' // comment\n}`);

      expect(request.body?.json).toBeUndefined();
      expect(request.body?.jsonError).toMatch(/JSON/);
      expect(request.body?.repairedJson).toEqual({ positions: [{ longitude: 35, latitude: 32 }], productType: 'DTM' });
    });
  });

  describe('unsupported input', () => {
    it.each([
      ['fetch', `const res = await fetch('https://x.example.com/points', { method: 'POST', body: JSON.stringify({ a: 1 }) });`, 'fetch_snippet'],
      ['fetch with a variable', 'fetch(url, { headers })', 'fetch_snippet'],
      ['axios.post', `axios.post('https://x.example.com/points', { positions: [] })`, 'axios_snippet'],
      ['axios()', `axios({ method: 'post', url: 'https://x.example.com/points' })`, 'axios_snippet'],
      ['a python script', `requests.post("https://x.example.com/points", json={})`, 'code_snippet'],
      [
        'an XML declaration',
        `POST <RASTER-CATALOG-SERVICE_URL>/csw?token=<TOKEN>\n<?xml version="1.0"?><csw:GetRecords service="CSW"></csw:GetRecords>`,
        'xml_body',
      ],
      ['curl with an XML body', `curl -X POST https://x.example.com/csw -d '<csw:GetRecords service="CSW" version="2.0.2"/>'`, 'xml_body'],
      ['curl with an XML content type', `curl -X POST https://x.example.com/csw -H 'Content-Type: application/xml' -d @request.xml`, 'xml_body'],
      ['a fenced xml block', '```xml\n<a><b>1</b></a>\n```', 'xml_body'],
      [
        'a bare CSW body with a prolog and a namespace',
        'Why is this failing?\n<?xml version="1.0"?>\n<csw:GetRecords xmlns:csw="http://www.opengis.net/cat/csw/2.0.2" service="CSW" version="2.0.2"><csw:Query typeNames="csw:Record"/></csw:GetRecords>',
        'xml_body',
      ],
      [
        'a bare CSW body with a default namespace',
        '<GetRecords xmlns="http://www.opengis.net/cat/csw/2.0.2" service="CSW" version="2.0.2"><Query typeNames="Record"/></GetRecords>',
        'xml_body',
      ],
      [
        'a fenced CSW body with a schema location',
        '```xml\n<csw:GetRecords xmlns:csw="http://www.opengis.net/cat/csw/2.0.2" xsi:schemaLocation="http://www.opengis.net/cat/csw/2.0.2 http://schemas.opengis.net/csw/2.0.2/CSW-discovery.xsd" service="CSW"></csw:GetRecords>\n```',
        'xml_body',
      ],
    ])('should decline %s', (_, text, reason) => {
      const result = parseRequest(text);

      expect(result).toMatchObject({ kind: 'unsupported', reason });
      expect(result.kind === 'unsupported' && result.message.length).toBeGreaterThan(20);
    });

    it('should not mistake <TOKEN> or <REDACTED> for XML', () => {
      expect(parseRequest('curl -H "x-api-key: <REDACTED>" https://x.example.com/layers').kind).toBe('request');
      expect(parseRequest('url: <GEOCODING_URL>/search/query?query=a&token=<TOKEN> fails').kind).toBe('request');
    });

    it('should not mistake prose about fetching for a snippet', () => {
      expect(parseRequest('I want to fetch (the elevation of) a point: https://x.example.com/points').kind).toBe('request');
    });
  });
});
