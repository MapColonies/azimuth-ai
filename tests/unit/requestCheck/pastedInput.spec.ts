import { describe, expect, it } from 'vitest';
import { parseRequest, type CheckResult } from '@src/requestCheck';
import { createChecker } from './helpers';

const checker = createChecker();

function expectPasses(result: CheckResult): void {
  expect(result.suggestion).toBeDefined();

  const again = checker.check(result.suggestion?.text ?? '');

  expect(again.status).toBe('checked');
  expect(again.problems).toEqual([]);
}

const QUERY_PROBLEMS = ['unknown_parameter', 'missing_required'];

describe('a request pasted together with other things', () => {
  describe('XML or HTML that is not the request body', () => {
    it.each([
      [
        'an HTML error page after a curl',
        `curl 'https://g.corp/search/location/query?qury=school&token=<REDACTED>' and I get: <html><body><h1>404</h1></body></html>`,
      ],
      ['an XML error after a curl', `curl 'https://g.corp/search/location/query?qury=school' it returns <error><code>1</code></error>`],
      [
        'an HTML page after a raw URL',
        `https://g.corp/search/location/query?qury=school gives\n<!DOCTYPE html>\n<html><body>Not found</body></html>`,
      ],
      [
        'an XML error in a fenced block after a raw URL',
        'https://g.corp/search/location/query?qury=school\nThe response is\n```xml\n<Error><Code>NoSuchKey</Code></Error>\n```',
      ],
    ])('should still check the request next to %s', (_, text) => {
      const result = checker.check(text);

      expect(result.status).toBe('checked');
      expect(result.problems.map((problem) => problem.type)).toEqual(QUERY_PROBLEMS);
    });

    it('should still check a JSON body followed by an XML error', () => {
      const result = checker.check('{"positions":[{"longitude":"35","latitude":32}]} and then I get <error>x</error>');

      expect(result.status).toBe('checked');
      expect(result.problems).toMatchObject([{ type: 'bad_type', name: '/positions/0/longitude' }]);
    });

    it('should not read an HTML value inside a JSON body as an XML body', () => {
      const result = checker.check(
        `curl -X POST https://e.corp/points -H 'Content-Type: application/json' -d '{"positions":[{"longitude":35,"latitude":32}],"note":"<b>a</b>"}'`
      );

      expect(result.status).toBe('checked');

      const bare = checker.check(
        'POST https://e.corp/points\n{"positions":[{"longitude":35,"latitude":32}],"note":"<?xml version=\\"1.0\\"?><b>a</b>"}'
      );

      expect(bare.status).toBe('checked');
    });

    it.each([
      [
        'an XML declaration after a POST',
        'POST https://x.corp/csw?token=<REDACTED>\n<?xml version="1.0"?><csw:GetRecords service="CSW"></csw:GetRecords>',
      ],
      ['a request that names its XML content type', 'POST https://x.corp/csw\nContent-Type: application/xml\n<a>1</a>'],
      ['an XML body after a URL', 'I send this to https://x.corp/csw:\n<GetRecords service="CSW"><Query/></GetRecords>'],
    ])('should still decline %s', (_, text) => {
      expect(checker.check(text).status).toBe('unsupported');
    });
  });

  describe('code snippets', () => {
    it('should check a raw URL that is followed by a mention of fetch', () => {
      const result = checker.check(`https://g.corp/search/location/query?qury=school - I also tried fetch('x') and got the same`);

      expect(result.status).toBe('checked');
    });

    it('should still decline a URL that is part of the code', () => {
      expect(parseRequest(`const url = 'https://g.corp/search/location/query?query=a';\nconst res = await fetch(url);`)).toMatchObject({
        kind: 'unsupported',
        reason: 'fetch_snippet',
      });
      expect(parseRequest(`fetch('https://g.corp/search/location/query?query=a')`)).toMatchObject({ kind: 'unsupported' });
    });
  });
});

describe('curl options that carry query values', () => {
  it('should keep a --data-urlencode value literal', () => {
    const request = parseRequest(`curl -G 'https://g.corp/search/location/query' --data-urlencode 'query=Ben & Jerry+Co%41'`);

    expect(request).toMatchObject({ kind: 'request', query: [{ name: 'query', value: 'Ben & Jerry+Co%41' }] });
    expect(checker.check(`curl -G 'https://g.corp/search/location/query' --data-urlencode 'query=Ben & Jerry'`).problems).toEqual([]);
  });

  it('should not truncate the search text of a suggestion', () => {
    const result = checker.check(`curl -G 'https://g.corp/search/location/query' --data-urlencode 'qury=Ben & Jerry'`);

    expect(result.suggestion?.text).toContain('query=Ben%20%26%20Jerry');

    expectPasses(result);
  });

  it('should read the name@file form of --data-urlencode', () => {
    const request = parseRequest(`curl -G 'https://g.corp/search/location/query' --data-urlencode query@words.txt`);

    expect(request).toMatchObject({ kind: 'request', query: [{ name: 'query', value: '<FILE_CONTENT>' }] });
  });

  it('should read the =content form of --data-urlencode', () => {
    const request = parseRequest(`curl -G 'https://g.corp/search/location/query' --data-urlencode '=school'`);

    expect(request).toMatchObject({ kind: 'request', query: [{ name: 'school', value: '' }] });
  });

  it('should add --url-query values to the query', () => {
    const result = checker.check(`curl --url-query 'query=school' https://g.corp/search/location/query`);

    expect(result.status).toBe('checked');
    expect(result.problems).toEqual([]);
  });
});

describe('a URL next to a JSON body without a method', () => {
  const text = 'I call https://elev.corp/points with\n```json\n{"positions":[{"longitude":"35","latitude":32}]}\n```';

  it('should use the one method that takes a body and still report the body problems', () => {
    const result = checker.check(text);

    expect(result.status).toBe('checked');
    expect(result.operation).toBe('POST /points');
    expect(result.problems).toMatchObject([{ type: 'bad_type', name: '/positions/0/longitude' }]);
    expect(result.notes.join(' ')).toContain('POST was assumed');
    expect(result.notes.join(' ')).not.toContain('not held against');
  });

  it('should suggest a curl command', () => {
    const result = checker.check(text);

    expect(result.suggestion?.shape).toBe('curl');
    expect(result.suggestion?.text).toContain(`--request POST '<ELEVATION_SERVICE_URL>/points'`);
    expect(result.suggestion?.text).toContain('"longitude":35');

    expectPasses(result);
  });

  it('should not guess a method for a URL alone', () => {
    const result = checker.check('https://elev.corp/points?foo=1');

    expect(result.notes.join(' ')).toContain('not held against the request');
    expect(result.noSuggestion?.reason).toBe('method_unknown');
  });
});

describe('typos', () => {
  it('should read swapped neighbouring letters as one typo', () => {
    const result = checker.check('https://g.corp/search/location/query?qeury=school');

    expect(result.problems).toMatchObject([
      { type: 'unknown_parameter', name: 'qeury', didYouMean: 'query' },
      { type: 'missing_required', name: 'query' },
    ]);
    expect(result.suggestion?.text).toContain('query=school');

    expectPasses(result);
  });
});

describe('the host of the request', () => {
  it('should not check a path against the replica server when the host is a docs placeholder of another service', () => {
    const result = checker.check('<MAP_SERVER_RASTER_URL>/api/raster/v1/layers?token=<TOKEN>');

    expect(result.status).toBe('no_spec_match');
    expect(result.match).toEqual({ status: 'none', reason: 'host_of_another_service' });
  });

  it('should not check a path against a spec whose own placeholder belongs to another spec', () => {
    expect(checker.check('<ELEVATION_SERVICE_URL>/layers').status).toBe('no_spec_match');
  });

  it.each([
    ['its own placeholder', '<REPLICA_SERVER_URL>/layers?token=<TOKEN>'],
    ['a placeholder the docs do not use', '<MY_HOST>/layers?token=<TOKEN>'],
    ['a real host', 'https://replica.corp/layers?token=<TOKEN>'],
  ])('should check a request on %s', (_, text) => {
    expect(checker.check(text).status).toBe('checked');
  });
});

describe('suggestions that need more than one repair pass', () => {
  it('should fix the value of a field that is also misspelt', () => {
    const result = checker.check(
      `curl -X POST https://e.corp/points -H 'Content-Type: application/json' -d '{"productType":"DTM","position":[{"longitude":"35.1","latitude":32}]}'`
    );

    expect(result.problems.map((problem) => problem.type)).toEqual(['missing_required', 'unknown_parameter']);
    expect(JSON.parse(/--data '(.*)'/.exec(result.suggestion?.text ?? '')?.[1] ?? 'null')).toEqual({
      productType: 'DTM',
      positions: [{ longitude: 35.1, latitude: 32 }],
    });

    expectPasses(result);
  });
});

describe('values of the consumer in suggestions', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdef';

  it('should not copy a token-shaped value of a body field', () => {
    const result = checker.check(
      `curl -X POST https://e.corp/feedback -H 'Content-Type: application/json' -d '{"request_id":"${jwt}","chosen_result":1}'`
    );

    expect(result.suggestion?.text).not.toContain('eyJ');

    expectPasses(result);
  });

  it('should not copy an absolute URL or a token-shaped value of a query parameter', () => {
    const result = checker.check(`https://g.corp/search/location/query?query=https://myhost.corp/x&qury=1&geo_context_name=${jwt}`);
    const text = result.suggestion?.text ?? '';

    expect(text).not.toContain('myhost');
    expect(text).not.toContain('eyJ');
    expect(text).not.toContain('g.corp');
  });
});

describe('review follow-ups', () => {
  describe('a misspelt credential in the query', () => {
    it.each(['s3cr3tValue123', '<REDACTED>'])('should never carry the value %s into the suggestion', (value) => {
      const result = checker.check(`curl 'https://geo.corp.internal/search/location/query?query=school&limit=abc&tokn=${value}'`);

      expect(result.status).toBe('checked');
      expect(result.suggestion).toBeDefined();
      expect(result.suggestion?.text).not.toContain('s3cr3tValue123');
      expect(result.suggestion?.text).not.toContain('REDACTED');
      expect(result.suggestion?.text).not.toMatch(/tok[e]?n=/i);
      expect(result.suggestion?.text).toContain('x-api-key: <TOKEN>');

      expectPasses(result);
    });

    it('should send the credential once for a bare URL too', () => {
      const result = checker.check('https://geo.corp/search/location/query?query=school&limit=abc&tokn=s3cr3tValue123');

      expect(result.suggestion?.text).not.toContain('s3cr3tValue123');
      expect(result.suggestion?.text.match(/<TOKEN>/g)).toHaveLength(1);
    });
  });

  describe('XML bodies of real spec paths, described with a question', () => {
    it.each([
      ['fails', 'This request fails:\nPOST https://exp.corp.net/export-tasks\n<?xml version="1.0"?>\n<exportRequest><id>abc</id></exportRequest>'],
      [
        'an error, in a fence',
        'I get an error with this request: POST https://exp.corp.net/export-tasks\n```xml\n<request><id>1</id></request>\n```',
      ],
      ['a 500', 'Hi, my request returns 500:\nPOST https://exp.corp.net/export-tasks\nContent body:\n<request><id>1</id></request>'],
      ['400 on points', 'POST https://e.corp/points returns 400\n<positions><position/></positions>'],
      ['400 on feedback', 'Why 400? POST https://e.corp/feedback\n<feedback><text>x</text></feedback>'],
    ])('should decline them (%s)', (_, text) => {
      expect(checker.check(text).status).toBe('unsupported');
    });

    it('should still check a request that is followed by the XML of the answer', () => {
      const result = checker.check(
        'POST https://e.corp/points\n{"positions":[{"longitude":"35","latitude":32}]}\nThe response is:\n```xml\n<positions><position/></positions>\n```'
      );

      expect(result.status).toBe('checked');
    });
  });

  describe('a request with its JSON body followed by a pasted XML answer', () => {
    const BODY = '{"positions":[{"longitude":"35.2","latitude":32}]}';

    it.each([
      [
        'I get this error',
        `POST https://elev.corp/points\n\`\`\`json\n${BODY}\n\`\`\`\nI get this error:\n<?xml version="1.0"?>\n<error><message>Bad</message></error>`,
      ],
      ['a status line', `POST https://elev.corp/points\n${BODY}\nStatus 400:\n<ErrorResponse><Code>x</Code></ErrorResponse>`],
      ['it fails with', `POST https://elev.corp/points\n${BODY}\nit fails with\n\`\`\`xml\n<error>bad</error>\n\`\`\``],
      ['Got', `POST https://elev.corp/points\n${BODY}\nGot:\n<?xml version="1.0"?>\n<ExceptionReport><x/></ExceptionReport>`],
      ['plain words', `POST https://elev.corp/points\n${BODY}\nwhat is wrong\n<result><x/></result>`],
    ])('should check the request (%s)', (_, text) => {
      expect(checker.check(text).status).toBe('checked');
    });

    it.each([
      ['I get back', 'POST https://elev.corp/points\nI get back\n<?xml version="1.0"?><message>missing body</message>'],
      ['a Hebrew cue', 'POST https://elev.corp/points\nקיבלתי את השגיאה\n<?xml version="1.0"?><message>x</message>'],
    ])('should not read the answer as the body of a POST with no body (%s)', (_, text) => {
      expect(checker.check(text).status).not.toBe('unsupported');
    });
  });

  describe('an XML body written before the request, or after a curl command with no data', () => {
    const XB = '<?xml version="1.0"?>\n<exportRequest><catalogRecordID>abc</catalogRecordID></exportRequest>';

    it.each([
      ['a "request fails" question and a Body label', `My request fails with 400. Body:\n${XB}\nsent to POST https://exp.corp.net/export-tasks`],
      ['an error and a Body label', `Getting an error. Body:\n${XB}\nURL: POST https://exp.corp.net/export-tasks`],
      [
        'a fence',
        'Export keeps failing, here is my request body:\n```xml\n<exportRequest><id>abc</id></exportRequest>\n```\nand I POST it to https://exp.corp.net/export-tasks',
      ],
      ['a points request', `Why does it fail? the body:\n<positions><p/></positions>\nPOST https://e.corp/points`],
      [
        'a curl command and "with this body"',
        `My export fails:\ncurl -X POST https://exp.corp.net/export-tasks -H 'x-api-key: <REDACTED>'\nwith this body:\n${XB}`,
      ],
      ['a curl command and a fenced payload', 'curl -X POST https://e.corp/points\nthe payload:\n```xml\n<positions><p/></positions>\n```'],
    ])('should decline it (%s)', (_, text) => {
      expect(checker.check(text).status).toBe('unsupported');
    });

    it('should check a body-less curl followed by the XML of the answer', () => {
      expect(
        checker.check("curl -X POST https://exp.corp.net/export-tasks -H 'x-api-key: <REDACTED>'\nI get this error:\n<error><m>x</m></error>").status
      ).toBe('checked');
    });
  });

  describe('XML next to a request that takes no body, or next to no request', () => {
    it.each([
      ['GET and an answer', 'Why does this fail?\nGET https://g.corp/search/location/query?qury=school\n<Response><Message>bad</Message></Response>'],
      ['GET and "sending"', 'GET https://g.corp/search/location/query?qury=school\nsending it gives:\n<Response><a>1</a></Response>'],
    ])('should check the request (%s)', (_, text) => {
      expect(checker.check(text).status).toBe('checked');
    });

    it('should not call a pasted HTML error page a request', () => {
      expect(checker.check('I get this error page:\n<html><body>502 Bad Gateway</body></html>').status).toBe('no_request');
    });
  });

  describe('Hebrew query values', () => {
    it('should read the parameters after a value that has a word starting with vav', () => {
      const result = checker.check('https://geo.corp/search/location/query?query=בית ספר ושם&limit=abc');

      expect(result.problems.map((problem) => problem.name)).toContain('limit');
    });
  });

  describe('XML sent to a URL given without a method', () => {
    it('should decline it when the text says it is the body', () => {
      expect(checker.check('https://elev.corp/points with this body fails:\n<points><p>1</p></points>').status).toBe('unsupported');
    });
  });

  describe('paths and hosts', () => {
    it('should not take a portal route in prose for a request', () => {
      expect(checker.check('I followed /docs/MapColonies/vector/Services/geocoding/feedback but my request returns 400').status).toBe('no_request');
    });

    it('should not take a bare path in prose for a request', () => {
      expect(checker.check('the /feedback endpoint is slow').status).toBe('no_request');
    });

    it('should check a request that is written with the generic <SERVICE_URL>', () => {
      expect(checker.check('<SERVICE_URL>/search/location/query?query=school&limit=abc')).toMatchObject({
        status: 'checked',
        spec: { id: 'geocoding-openapi' },
      });
    });

    it('should not correct a typo in a path of another service', () => {
      expect(checker.check('<VECTOR_NOMINATIM_SERVICE_URL>/search/qurey?q=x')).toMatchObject({
        status: 'no_spec_match',
        match: { reason: 'host_of_another_service' },
      });
    });
  });

  describe('input that is only partly read', () => {
    it('should say that a body was ignored because the operation takes none', () => {
      const result = checker.check('https://e.corp/export-tasks/5\n{"a":1}');

      expect(result.status).toBe('checked');
      expect(result.notes.join(' ')).toMatch(/body was pasted/);
    });

    it('should read a query value that has unencoded spaces up to the next parameter', () => {
      const result = checker.check('הבקשה הזאת נכשלת: https://geo.corp/search/location/query?query=בית ספר&limit=abc');

      expect(result.problems).toMatchObject([{ type: 'bad_type', name: 'limit' }]);
    });

    it('should not read HTML in a query value as an XML body', () => {
      const result = checker.check('https://geo.corp/search/location/query?query=<b>school</b>&limit=abc');

      expect(result.status).toBe('checked');
      expect(result.problems).toMatchObject([{ type: 'bad_type', name: 'limit' }]);
    });
  });
});
