import type { RedactionKind } from '@src/redaction';

/** Every credential form the portal docs teach, plus the extra forms the redaction handles. */
type CredentialForm =
  | 'query-token'
  | 'ampersand-token'
  | 'ogc-kvp-token'
  | 'form-body-token'
  | 'json-body-token'
  | 'api-key-header-curl'
  | 'api-key-header-raw'
  | 'api-key-header-js'
  | 'cesium-query-parameters'
  | 'bearer'
  | 'jwt'
  | 'url-encoded'
  | 'userinfo'
  | 'curl-basic-auth'
  | 'authorization-basic'
  | 'known-secret'
  | 'bracketed-credential';

interface PositiveCase {
  name: string;
  form: CredentialForm;
  input: string;
  expected: string;
  /** the expected `redactions`, by kind */
  kinds: Partial<Record<RedactionKind, number>>;
  placeholders?: string[];
}

interface NegativeCase {
  name: string;
  input: string;
  /** most negative cases must come back untouched; the rest say what they report */
  placeholders?: string[];
}

// Fake values, shaped like the real ones (JWT, hex, base64url) but not valid for anything.
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmYWtlLXVzZXIiLCJhdWQiOlsicmFzdGVyIl19.Zm9vYmFyYmF6cXV4X2Zha2Vfc2lnbmF0dXJl';
const JWT_UNSIGNED_PARTS = 2;
const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const KEY = 'Xy7Qp2Lm9Vt4Rk8Ws3Nd6Hb1Jc5Fg0Za';
const R = '<REDACTED>';
const NO_BREAK_SPACE_CODE = 0xa0;
const NBSP = String.fromCharCode(NO_BREAK_SPACE_CODE);
/** longer than the window the patterns match a value in, so the rest of it has to be found by the continuation */
const LONG_CREDENTIAL_REPEATS = 300;
const LONG_CREDENTIAL = 'Ab1'.repeat(LONG_CREDENTIAL_REPEATS);

const POSITIVE_CASES: PositiveCase[] = [
  // ?token= / &token= / token= in OGC KVP
  {
    name: 'WMTS tile URL with ?token=',
    form: 'query-token',
    input: `curl '<MAP_SERVER_RASTER_URL>/wmts/bluemarble-1.0-OrthophotoHistory/newGrids/2/0/2.png?token=${TOKEN}'`,
    expected: `curl '<MAP_SERVER_RASTER_URL>/wmts/bluemarble-1.0-OrthophotoHistory/newGrids/2/0/2.png?token=${R}'`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'catalog CSW URL with &token= between other parameters',
    form: 'ampersand-token',
    input: `http://catalog.example.local:8080/csw?service=CSW&version=2.0.2&token=${TOKEN}&request=GetCapabilities`,
    expected: `http://catalog.example.local:8080/csw?service=CSW&version=2.0.2&token=${R}&request=GetCapabilities`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'simple catalog viewer URL with token last',
    form: 'ampersand-token',
    input: `http://viewer.example.local/simple-catalog-viewer?model_ids=MODEL_ID1,MODEL_ID2&position=1.5,3,13&token=${TOKEN}`,
    expected: `http://viewer.example.local/simple-catalog-viewer?model_ids=MODEL_ID1,MODEL_ID2&position=1.5,3,13&token=${R}`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'OGC KVP GetFeature with upper-case TOKEN',
    form: 'ogc-kvp-token',
    input: `GET /wfs?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=mc:layer-parts&TOKEN=${TOKEN} HTTP/1.1`,
    expected: `GET /wfs?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=mc:layer-parts&TOKEN=${R} HTTP/1.1`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'WMS GetMap in a markdown link and its text',
    form: 'ogc-kvp-token',
    input: `[http://wms.example.local/wms?layers=a&token=${TOKEN}&bbox=0,0,1,1](http://wms.example.local/wms?layers=a&token=${TOKEN}&bbox=0,0,1,1)`,
    expected: `[http://wms.example.local/wms?layers=a&token=${R}&bbox=0,0,1,1](http://wms.example.local/wms?layers=a&token=${R}&bbox=0,0,1,1)`,
    kinds: { 'token-param': 2 },
  },
  {
    name: 'token in a single-quoted WMS url inside JS',
    form: 'query-token',
    input: `const layer = L.tileLayer(parsedUrl + '?token=${TOKEN}', { maxZoom: 18 });`,
    expected: `const layer = L.tileLayer(parsedUrl + '?token=${R}', { maxZoom: 18 });`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'form-encoded POST body with --data',
    form: 'form-body-token',
    input: `curl -X POST '<SERVICE_URL>/export' -H 'Content-Type: application/x-www-form-urlencoded' --data 'token=${TOKEN}&layer=orthophoto-2023&format=geotiff'`,
    expected: `curl -X POST '<SERVICE_URL>/export' -H 'Content-Type: application/x-www-form-urlencoded' --data 'token=${R}&layer=orthophoto-2023&format=geotiff'`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'raw form-encoded body on its own line',
    form: 'form-body-token',
    input: `POST /export HTTP/1.1\nHost: service.example.local\nContent-Type: application/x-www-form-urlencoded\n\nlayer=orthophoto-2023&token=${TOKEN}`,
    expected: `POST /export HTTP/1.1\nHost: service.example.local\nContent-Type: application/x-www-form-urlencoded\n\nlayer=orthophoto-2023&token=${R}`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'JSON POST body with "token"',
    form: 'json-body-token',
    input: `curl -X POST '<SERVICE_URL>/jobs' -H 'Content-Type: application/json' -d '{"token": "${TOKEN}", "catalogId": "7f1c9e2a-0b3d-4c55-9d1e-2a6b8c4d5e6f"}'`,
    expected: `curl -X POST '<SERVICE_URL>/jobs' -H 'Content-Type: application/json' -d '{"token": "${R}", "catalogId": "7f1c9e2a-0b3d-4c55-9d1e-2a6b8c4d5e6f"}'`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'multi-line JSON body with a trailing comma and no space after the colon',
    form: 'json-body-token',
    input: `{\n  "token":"${TOKEN}",\n  "product_id": "ORTHO_2023"\n}`,
    expected: `{\n  "token":"${R}",\n  "product_id": "ORTHO_2023"\n}`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'JSON body escaped inside a JS string',
    form: 'json-body-token',
    input: `fetch(url, { method: 'POST', body: '{\\"token\\": \\"${TOKEN}\\", \\"id\\": 7}' })`,
    expected: `fetch(url, { method: 'POST', body: '{\\"token\\": \\"${R}\\", \\"id\\": 7}' })`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'x-api-key in curl --header (long form, from the DEM docs)',
    form: 'api-key-header-curl',
    input: `curl --location --request POST '<DEM_URL>/elevation' \\\n--header 'Content-Type: application/json' \\\n--header 'x-api-key: ${TOKEN}' \\\n--data '{"points": [[34.8, 31.9]]}'`,
    expected: `curl --location --request POST '<DEM_URL>/elevation' \\\n--header 'Content-Type: application/json' \\\n--header 'x-api-key: ${R}' \\\n--data '{"points": [[34.8, 31.9]]}'`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'x-api-key in curl -H with double quotes and upper case',
    form: 'api-key-header-curl',
    input: `curl -H "X-API-KEY: ${KEY}" "<SERVICE_URL>/layers"`,
    expected: `curl -H "X-API-KEY: ${R}" "<SERVICE_URL>/layers"`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'x-api-key in curl -H with no space after the colon and a user id header next to it',
    form: 'api-key-header-curl',
    input: `curl -H 'x-api-key:${KEY}' -H 'x-user-id: avi@mapcolonies.net' <SERVICE_URL>/health`,
    expected: `curl -H 'x-api-key:${R}' -H 'x-user-id: avi@mapcolonies.net' <SERVICE_URL>/health`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'raw HTTP request headers',
    form: 'api-key-header-raw',
    input: `GET /layers HTTP/1.1\nHost: service.example.local\nx-api-key: ${KEY}\nAccept: application/json\n`,
    expected: `GET /layers HTTP/1.1\nHost: service.example.local\nx-api-key: ${R}\nAccept: application/json\n`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'raw HTTP request headers with CRLF and mixed case',
    form: 'api-key-header-raw',
    input: `GET /layers HTTP/1.1\r\nHost: service.example.local\r\nX-Api-Key: ${KEY}\r\nAccept: */*\r\n`,
    expected: `GET /layers HTTP/1.1\r\nHost: service.example.local\r\nX-Api-Key: ${R}\r\nAccept: */*\r\n`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'x-api-key in a JS headers object, single-quoted key and value',
    form: 'api-key-header-js',
    input: `const res = await fetch(url, { headers: { 'x-api-key': '${KEY}' } });`,
    expected: `const res = await fetch(url, { headers: { 'x-api-key': '${R}' } });`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'x-api-key in a JS headers object, upper-case double-quoted key',
    form: 'api-key-header-js',
    input: `axios.get(url, { headers: { "X-API-KEY": "${KEY}" } })`,
    expected: `axios.get(url, { headers: { "X-API-KEY": "${R}" } })`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'x-api-key in a TS object with an unquoted camelCase key and a template literal',
    form: 'api-key-header-js',
    input: "const headers = { xApiKey: `${KEY_PLACEHOLDER}`, apiKey: '" + KEY + "' };",
    expected: "const headers = { xApiKey: `${KEY_PLACEHOLDER}`, apiKey: '" + R + "' };",
    kinds: { 'api-key': 1 },
  },
  {
    name: 'x-api-key set through a setter call',
    form: 'api-key-header-js',
    input: `xhr.setRequestHeader('x-api-key', '${KEY}');\nheaders.append("X-API-KEY", "${KEY}");`,
    expected: `xhr.setRequestHeader('x-api-key', '${R}');\nheaders.append("X-API-KEY", "${R}");`,
    kinds: { 'api-key': 2 },
  },
  {
    name: 'x-api-key in a Python headers dict',
    form: 'api-key-header-js',
    input: `requests.get(url, headers={'x-api-key': '${KEY}'}, params={'token': '${TOKEN}'})`,
    expected: `requests.get(url, headers={'x-api-key': '${R}'}, params={'token': '${R}'})`,
    kinds: { 'api-key': 1, 'token-field': 1 },
  },
  {
    name: 'Cesium Resource queryParameters with a quoted key',
    form: 'cesium-query-parameters',
    input: `const imagery = new Cesium.WebMapTileServiceImageryProvider({\n  url: new Cesium.Resource({\n    url: '<MAP_SERVER_RASTER_URL>/wmts/layer/{TileMatrix}/{TileCol}/{TileRow}.png',\n    queryParameters: { 'token': '${TOKEN}' },\n  }),\n});`,
    expected: `const imagery = new Cesium.WebMapTileServiceImageryProvider({\n  url: new Cesium.Resource({\n    url: '<MAP_SERVER_RASTER_URL>/wmts/layer/{TileMatrix}/{TileCol}/{TileRow}.png',\n    queryParameters: { 'token': '${R}' },\n  }),\n});`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'Cesium queryParameters with a bare key',
    form: 'cesium-query-parameters',
    input: `new Cesium.Resource({ url, queryParameters: { token: "${TOKEN}" } })`,
    expected: `new Cesium.Resource({ url, queryParameters: { token: "${R}" } })`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'Cesium queryParameters and headers together, as the docs show them',
    form: 'cesium-query-parameters',
    input: `// headers: { 'x-api-key': '${KEY}' },       // choose either header or query\nqueryParameters: { 'token': '${TOKEN}' },   // choose either header or query`,
    expected: `// headers: { 'x-api-key': '${R}' },       // choose either header or query\nqueryParameters: { 'token': '${R}' },   // choose either header or query`,
    kinds: { 'api-key': 1, 'token-field': 1 },
  },
  {
    name: 'token assigned to a constant',
    form: 'cesium-query-parameters',
    input: `const MAPCOLONIES_TOKEN = '${TOKEN}';\nconst RASTER_TOKEN = "${TOKEN}";`,
    expected: `const MAPCOLONIES_TOKEN = '${R}';\nconst RASTER_TOKEN = "${R}";`,
    kinds: { 'token-field': 2 },
  },
  {
    name: 'Authorization: Bearer header in curl',
    form: 'bearer',
    input: `curl -H 'Authorization: Bearer ${TOKEN}' <SERVICE_URL>/layers`,
    expected: `curl -H 'Authorization: Bearer ${R}' <SERVICE_URL>/layers`,
    kinds: { bearer: 1 },
  },
  {
    name: 'Authorization: Bearer as a raw header, lower case',
    form: 'bearer',
    input: `GET /layers HTTP/1.1\nauthorization: bearer ${TOKEN}\n`,
    expected: `GET /layers HTTP/1.1\nauthorization: bearer ${R}\n`,
    kinds: { bearer: 1 },
  },
  {
    name: 'Bearer in a JS headers object',
    form: 'bearer',
    input: `fetch(url, { headers: { Authorization: 'Bearer ${TOKEN}' } })`,
    expected: `fetch(url, { headers: { Authorization: 'Bearer ${R}' } })`,
    kinds: { bearer: 1 },
  },
  {
    name: 'a bearer token pasted in a sentence',
    form: 'bearer',
    input: `I get 401 with Bearer ${TOKEN} on the elevation service`,
    expected: `I get 401 with Bearer ${R} on the elevation service`,
    kinds: { bearer: 1 },
  },
  {
    name: 'curl --oauth2-bearer',
    form: 'bearer',
    input: `curl --oauth2-bearer ${TOKEN} <SERVICE_URL>/layers`,
    expected: `curl --oauth2-bearer ${R} <SERVICE_URL>/layers`,
    kinds: { bearer: 1 },
  },
  {
    name: 'JWT as a bare value in a sentence',
    form: 'jwt',
    input: `my token is ${FAKE_JWT} and it stopped working yesterday`,
    expected: `my token is ${R} and it stopped working yesterday`,
    kinds: { jwt: 1 },
  },
  {
    name: 'JWT as the value of an unrecognised key',
    form: 'jwt',
    input: `{"session": "${FAKE_JWT}", "layer": "orthophoto"}`,
    expected: `{"session": "${R}", "layer": "orthophoto"}`,
    kinds: { jwt: 1 },
  },
  {
    name: 'JWT as a ?token= value',
    form: 'jwt',
    input: `<SERVICE_URL>/wms?token=${FAKE_JWT}&layers=a`,
    expected: `<SERVICE_URL>/wms?token=${R}&layers=a`,
    kinds: { jwt: 1 },
  },
  {
    name: 'JWT with an empty signature',
    form: 'jwt',
    input: `${FAKE_JWT.split('.').slice(0, JWT_UNSIGNED_PARTS).join('.')}.`,
    expected: R,
    kinds: { jwt: 1 },
  },
  {
    name: 'URL-encoded ?token%3D inside a url parameter',
    form: 'url-encoded',
    input: `http://proxy.example.local/fetch?url=http%3A%2F%2Fmap.example.local%2Fwms%3Ftoken%3D${TOKEN}%26layers%3Dortho`,
    expected: `http://proxy.example.local/fetch?url=http%3A%2F%2Fmap.example.local%2Fwms%3Ftoken%3D${R}%26layers%3Dortho`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'URL-encoded JSON body',
    form: 'url-encoded',
    input: `payload=%7B%22token%22%3A%22${TOKEN}%22%2C%22id%22%3A7%7D`,
    expected: `payload=%7B%22token%22%3A%22${R}%22%2C%22id%22%3A7%7D`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'doubly URL-encoded token parameter',
    form: 'url-encoded',
    input: `redirect=http%253A%252F%252Fmap.example.local%252Fwms%253Ftoken%253D${TOKEN}%2526layers%253Dortho`,
    expected: `redirect=http%253A%252F%252Fmap.example.local%252Fwms%253Ftoken%253D${R}%2526layers%253Dortho`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'user:password@ in a URL',
    form: 'userinfo',
    input: `git clone https://svc-docs:hunter2hunter2@gitlab.example.local:8443/group/repo.git`,
    expected: `git clone https://svc-docs:${R}@gitlab.example.local:8443/group/repo.git`,
    kinds: { userinfo: 1 },
  },
  {
    name: 'user:password@ in a database url',
    form: 'userinfo',
    input: `DATABASE_URL=postgres://azimuth:s3cr3t-pass@10.1.2.3:5432/azimuth`,
    expected: `DATABASE_URL=postgres://azimuth:${R}@10.1.2.3:5432/azimuth`,
    kinds: { userinfo: 1 },
  },
  {
    name: 'curl -u user:password',
    form: 'curl-basic-auth',
    input: `curl -u admin:s3cr3t-pass <SERVICE_URL>/admin/layers`,
    expected: `curl -u admin:${R} <SERVICE_URL>/admin/layers`,
    kinds: { 'basic-auth': 1 },
  },
  {
    name: 'curl --user with quotes',
    form: 'curl-basic-auth',
    input: `curl --user "admin:s3cr3t-pass" <SERVICE_URL>/admin/layers`,
    expected: `curl --user "admin:${R}" <SERVICE_URL>/admin/layers`,
    kinds: { 'basic-auth': 1 },
  },
  {
    name: 'Authorization: Basic header',
    form: 'authorization-basic',
    input: `curl -H "Authorization: Basic YWRtaW46czNjcjN0LXBhc3M=" <SERVICE_URL>/admin`,
    expected: `curl -H "Authorization: Basic ${R}" <SERVICE_URL>/admin`,
    kinds: { authorization: 1 },
  },
  {
    name: 'Authorization header with the credential and no scheme',
    form: 'authorization-basic',
    input: `Authorization: ${KEY}`,
    expected: `Authorization: ${R}`,
    kinds: { authorization: 1 },
  },
  {
    name: 'an access_token and a client_secret in a form body',
    form: 'form-body-token',
    input: `grant_type=client_credentials&client_id=docs-portal&client_secret=${KEY}&access_token=${TOKEN}`,
    expected: `grant_type=client_credentials&client_id=docs-portal&client_secret=${R}&access_token=${R}`,
    kinds: { 'token-param': 2 },
  },
  {
    name: 'a secret in a well known vendor format',
    form: 'known-secret',
    input: `OPENROUTER=sk-or-v1-0123456789abcdef0123456789abcdef and AKIAIOSFODNN7EXAMPLE and ghp_0123456789abcdefghijklmnopqrstuvwxyz`,
    expected: `OPENROUTER=${R} and ${R} and ${R}`,
    kinds: { 'known-secret': 3 },
  },
  {
    name: 'several credentials of different kinds in one pasted request',
    form: 'query-token',
    input: `curl -H 'x-api-key: ${KEY}' -H 'Authorization: Bearer ${FAKE_JWT}' '<SERVICE_URL>/wms?layers=a&token=${TOKEN}'`,
    expected: `curl -H 'x-api-key: ${R}' -H 'Authorization: Bearer ${R}' '<SERVICE_URL>/wms?layers=a&token=${R}'`,
    kinds: { 'api-key': 1, jwt: 1, 'token-param': 1 },
  },
  {
    name: 'an unterminated quote redacts to the end of the line',
    form: 'json-body-token',
    input: `{"token": "${TOKEN}\n"layer": "ortho"}`,
    expected: `{"token": "${R}\n"layer": "ortho"}`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'a placeholder next to a real token reports the placeholder and removes the token',
    form: 'query-token',
    input: `curl '<SERVICE_URL_A>/wms?token=<TOKEN>' '<SERVICE_URL_B>/wms?token=${TOKEN}'`,
    expected: `curl '<SERVICE_URL_A>/wms?token=<TOKEN>' '<SERVICE_URL_B>/wms?token=${R}'`,
    kinds: { 'token-param': 1 },
    placeholders: ['<TOKEN>'],
  },
  // a real credential written inside the documented placeholder brackets is still a credential
  {
    name: 'a real token left inside the <TOKEN> brackets in a query',
    form: 'bracketed-credential',
    input: `<SERVICE_URL>/wmts?token=<${KEY}>`,
    expected: `<SERVICE_URL>/wmts?token=${R}`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'a real key left inside angle brackets in a curl header',
    form: 'bracketed-credential',
    input: `curl --header 'x-api-key: <${KEY}>' '<SERVICE_URL>/layers'`,
    expected: `curl --header 'x-api-key: ${R}' '<SERVICE_URL>/layers'`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'a real token left inside angle brackets in a JSON body',
    form: 'bracketed-credential',
    input: `{"token": "<${KEY}>", "layer": "a"}`,
    expected: `{"token": "${R}", "layer": "a"}`,
    kinds: { 'token-field': 1 },
  },
  {
    name: 'a real token left inside square brackets, braces and URL-encoded angle brackets',
    form: 'bracketed-credential',
    input: `?token=[${KEY}]&a=1\n?token={${KEY}}&a=1\n?token=%3C${KEY}%3E&a=1`,
    expected: `?token=${R}&a=1\n?token=${R}&a=1\n?token=${R}&a=1`,
    kinds: { 'token-param': 3 },
  },
  {
    name: 'a real bearer token left inside angle brackets',
    form: 'bracketed-credential',
    input: `Authorization: Bearer <${KEY}>`,
    expected: `Authorization: Bearer ${R}`,
    kinds: { bearer: 1 },
  },
  {
    name: 'a letters-only credential inside angle brackets that names no credential',
    form: 'bracketed-credential',
    input: `?token=<qpzmwxnevbrutcyk>`,
    expected: `?token=${R}`,
    kinds: { 'token-param': 1 },
  },
  // assignments through brackets, the way axios and requests set a header
  {
    name: 'x-api-key assigned through a bracket in axios defaults',
    form: 'api-key-header-js',
    input: `axios.defaults.headers.common['x-api-key'] = '${KEY}';`,
    expected: `axios.defaults.headers.common['x-api-key'] = '${R}';`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'x-api-key and token assigned through brackets with double quotes, and a Python dict',
    form: 'api-key-header-js',
    input: `headers["x-api-key"] = '${KEY}';\nparams["token"] = "${TOKEN}"\nsession.headers['X-API-KEY'] = '${KEY}'`,
    expected: `headers["x-api-key"] = '${R}';\nparams["token"] = "${R}"\nsession.headers['X-API-KEY'] = '${R}'`,
    kinds: { 'api-key': 2, 'token-field': 1 },
  },
  // the key and the value in two fields
  {
    name: 'Postman and HAR header entries with a name field and a value field',
    form: 'json-body-token',
    input: `{"key": "x-api-key", "value": "${KEY}"}\n{"name": "x-api-key", "value": "${KEY}"}\n{"name": "Authorization", "value": "Bearer ${KEY}"}`,
    expected: `{"key": "x-api-key", "value": "${R}"}\n{"name": "x-api-key", "value": "${R}"}\n{"name": "Authorization", "value": "Bearer ${R}"}`,
    kinds: { 'api-key': 2, bearer: 1 },
  },
  {
    name: 'a header entry whose value is a documented placeholder',
    form: 'json-body-token',
    input: `{"name": "x-api-key", "value": "<TOKEN>"}`,
    expected: `{"name": "x-api-key", "value": "<TOKEN>"}`,
    kinds: {},
    placeholders: ['<TOKEN>'],
  },
  // pasted text
  {
    name: 'a non-breaking space after the colon of a header and around an equals sign',
    form: 'api-key-header-raw',
    input: `x-api-key:${NBSP}${KEY}\ntoken${NBSP}=${NBSP}${TOKEN}`,
    expected: `x-api-key:${NBSP}${R}\ntoken${NBSP}=${NBSP}${R}`,
    kinds: { 'api-key': 1, 'token-field': 1 },
  },
  {
    name: 'a credential glued to the next key',
    form: 'query-token',
    input: `?token=${TOKEN}token=x`,
    expected: `?token=${R}`,
    kinds: { 'token-param': 1 },
  },
  {
    name: 'a credential longer than the matching window is removed whole',
    form: 'query-token',
    input: `?token=${LONG_CREDENTIAL}&a=1\nAuthorization: Bearer ${LONG_CREDENTIAL} done\nx-api-key: ${LONG_CREDENTIAL}`,
    expected: `?token=${R}&a=1\nAuthorization: Bearer ${R} done\nx-api-key: ${R}`,
    kinds: { 'token-param': 1, bearer: 1, 'api-key': 1 },
  },
  {
    name: 'curl -u on a continuation line of a multi-line curl command',
    form: 'curl-basic-auth',
    input: `curl -X POST \\\n  -H 'Accept: application/json' \\\n  -u bob:${TOKEN} \\\n  '<SERVICE_URL>/csw'`,
    expected: `curl -X POST \\\n  -H 'Accept: application/json' \\\n  -u bob:${R} \\\n  '<SERVICE_URL>/csw'`,
    kinds: { 'basic-auth': 1 },
  },
  {
    name: 'curl -u with the user name and password after another command that also uses -u',
    form: 'curl-basic-auth',
    input: `docker run -u 1000:1000 img\ncurl -u bob:${TOKEN} '<SERVICE_URL>/csw'`,
    expected: `docker run -u 1000:1000 img\ncurl -u bob:${R} '<SERVICE_URL>/csw'`,
    kinds: { 'basic-auth': 1 },
  },
  {
    name: 'a token concatenated onto a URL as a string literal',
    form: 'query-token',
    input: `url + '&token=' + '${KEY}'\nurl + "&token=" + f"${KEY}" + "&a=1"\nurl + '?token='+'${KEY}'`,
    expected: `url + '&token=' + '${R}'\nurl + "&token=" + f"${R}" + "&a=1"\nurl + '?token='+'${R}'`,
    kinds: { 'token-param': 3 },
  },
  {
    name: 'an x-api-key concatenated onto a URL as a string literal',
    form: 'api-key-header-js',
    input: `const u = base + "?x-api-key=" + '${KEY}';`,
    expected: `const u = base + "?x-api-key=" + '${R}';`,
    kinds: { 'api-key': 1 },
  },
  {
    name: 'Go := and PHP => assignments',
    form: 'api-key-header-js',
    input: `token := "${KEY}"\n$headers = ['x-api-key' => '${KEY}'];`,
    expected: `token := "${R}"\n$headers = ['x-api-key' => '${R}'];`,
    kinds: { 'token-field': 1, 'api-key': 1 },
  },
  {
    name: 'a Python f-string, a Python bytes literal and a C# verbatim string',
    form: 'api-key-header-js',
    input: `headers = {"x-api-key": f"${KEY}", "token": b'${KEY}'}\nvar s = new X { Token = @"${KEY}" };`,
    expected: `headers = {"x-api-key": f"${R}", "token": b'${R}'}\nvar s = new X { Token = @"${R}" };`,
    kinds: { 'api-key': 1, 'token-field': 2 },
  },
  {
    name: 'an Authorization header set through a call, with and without a scheme',
    form: 'authorization-basic',
    input: `xhr.setRequestHeader('Authorization', 'Basic dXNlcjpodW50ZXIyUGE1NQ==')\nreq.Header.Set("Authorization", "${KEY}")\nconn.setRequestProperty("Authorization", "Basic dXNlcjpodW50ZXIyUGE1NQ==");`,
    expected: `xhr.setRequestHeader('Authorization', 'Basic ${R}')\nreq.Header.Set("Authorization", "${R}")\nconn.setRequestProperty("Authorization", "Basic ${R}");`,
    kinds: { authorization: 3 },
  },
  {
    name: 'a curl password and a URL password longer than the matching window',
    form: 'curl-basic-auth',
    input: `curl -u admin:${LONG_CREDENTIAL} https://h\ncurl https://u:${LONG_CREDENTIAL}@h/x`,
    expected: `curl -u admin:${R} https://h\ncurl https://u:${R}@h/x`,
    kinds: { 'basic-auth': 1, userinfo: 1 },
  },
  {
    name: 'curl glued to a word character and -u glued to its user',
    form: 'curl-basic-auth',
    input: `_curl -X POST -u bob:${TOKEN} h\n%26curl -u bob:${TOKEN} h\ncurl -uadmin:${TOKEN} https://h`,
    expected: `_curl -X POST -u bob:${R} h\n%26curl -u bob:${R} h\ncurl -uadmin:${R} https://h`,
    kinds: { 'basic-auth': 3 },
  },
  {
    name: 'sk- keys with a known prefix or with mixed case and digits',
    form: 'known-secret',
    input: `key sk-proj-abcdefghijklmnopqrstuvwx and sk-${KEY}${KEY}`,
    expected: `key ${R} and ${R}`,
    kinds: { 'known-secret': 2 },
  },
];

/** Things that must stay exactly as written: hostnames, IPs, ports, paths, ids, prose and documented placeholders. */
const NEGATIVE_CASES: NegativeCase[] = [
  { name: 'hostname, port and path', input: `curl http://map-server.raster.example.local:8080/wmts/bluemarble-1.0/newGrids/2/0/2.png` },
  { name: 'IP address and port', input: `curl http://10.28.11.125:8080/layers?layers=orthophoto&format=image/png` },
  { name: 'UUID layer and product ids', input: `GET /records/7f1c9e2a-0b3d-4c55-9d1e-2a6b8c4d5e6f?productId=ORTHO_2023&productVersion=1.2` },
  { name: 'email in a user id header', input: `curl -H 'x-user-id: avi@mapcolonies.net' <SERVICE_URL>/health` },
  { name: 'email address in prose', input: `Ask avi@mapcolonies.net for access to the staging environment.` },
  { name: 'URL with a port and an @ in the path', input: `http://localhost:3000/docs/@scope/package/readme` },
  { name: 'Valhalla encoded polyline', input: `"shape": "ivo{kAvg{{pCiMlJ{FfDgDm@c_AqxBeFO}}@\`]"` },
  {
    name: 'prose that mentions the word token',
    input: `Every request needs a token. The token should be used in every request, and the token might have an expiration date.`,
  },
  { name: 'prose that mentions token with a colon', input: `Token: a JWT you can get from the product owner.` },
  {
    name: 'prose about x-api-key and Bearer',
    input: `Send the key as the x-api-key header. We do not use Bearer authentication; a bearer token is not accepted.`,
  },
  {
    name: 'markdown table row that names the credential',
    input: `| **How we supply the token** | **Name** |\n| Query | token |\n| Header | x-api-key |`,
  },
  { name: 'token_type and max_tokens style names', input: `{"token_type": "bearer", "max_tokens": 100, "tokenizer": "bge"}` },
  { name: 'tokens counted for the LLM', input: `usage: prompt_tokens=412 completion_tokens=87 max_tokens=1024` },
  {
    name: 'query parameters that are not credentials',
    input: `/wfs?service=WFS&request=GetFeature&typeNames=mc:layer-parts&bbox=34.7,31.8,34.9,32.0&count=10`,
  },
  { name: 'empty token value', input: `<SERVICE_URL>/wms?token=&layers=a` },
  { name: 'null and undefined token values', input: `const options = { token: null, 'x-api-key': undefined };` },
  { name: 'TypeScript types', input: `interface Options { token: string; apiKey?: string; secret: string }` },
  {
    name: 'variable references in a Cesium object',
    input: `queryParameters: { 'token': MAPCOLONIES_TOKEN },\nheaders: { 'x-api-key': MAPCOLONIES_TOKEN },`,
  },
  { name: 'variable references in JS', input: `fetch(url, { headers: { 'x-api-key': apiKey, Authorization: authHeader } });` },
  {
    name: 'process.env and config references',
    input: `const headers = { 'x-api-key': process.env.API_KEY, token: config.token, 'X-API-KEY': getToken() };`,
  },
  { name: 'shell variable references', input: `curl -H "x-api-key: $API_KEY" "<SERVICE_URL>/wms?token=\${TOKEN_VAR}&layers=a"` },
  { name: 'Bearer built from a variable', input: "fetch(url, { headers: { Authorization: 'Bearer ' + token } });\nconst h = `Bearer ${token}`;" },
  { name: 'JWT-looking prefix too short to be a token', input: `Tokens start with eyJ and have three parts.` },
  { name: 'a doc sentence with eyJ and dots', input: `The header decodes to {"alg":...} and looks like eyJ...` },
  { name: 'a dotted version number and file name', input: `openapi-3.0.3.yaml 1.2.3 elevation.service.v1` },
  {
    name: 'documented placeholder <TOKEN> in a URL',
    input: `<SERVICE_URL>/SUB/PATH?token=<TOKEN>`,
    placeholders: ['<TOKEN>'],
  },
  {
    name: 'documented placeholder in a curl header',
    input: `curl --location --request <HTTP_METHOD> '<SERVICE_URL>' --header 'x-api-key: <TOKEN>'`,
    placeholders: ['<TOKEN>'],
  },
  { name: 'documented placeholder in JSON', input: `{\n  "token": "<token>",\n  "layer": "x"\n}`, placeholders: ['<token>'] },
  {
    name: 'bare TOKEN placeholder from the docs',
    input: `http://url-to-viewer/simple-catalog-viewer?model_ids=MODEL_ID1&token=TOKEN&position=1.5,3,13`,
    placeholders: ['TOKEN'],
  },
  { name: 'YOUR_TOKEN placeholder', input: `curl '<SERVICE_URL>/wms?token=YOUR_TOKEN&layers=a'`, placeholders: ['YOUR_TOKEN'] },
  { name: 'bracket placeholder', input: `curl -H 'x-api-key: [TOKEN]' <SERVICE_URL>/layers`, placeholders: ['[TOKEN]'] },
  { name: 'curly placeholder', input: `<SERVICE_URL>/wms?token={token}&layers=a`, placeholders: ['{token}'] },
  { name: 'double curly placeholder', input: `{"x-api-key": "{{apiKey}}"}`, placeholders: ['{{apiKey}}'] },
  { name: 'dashed placeholder', input: `-H 'x-api-key: your-api-key'`, placeholders: ['your-api-key'] },
  { name: 'placeholder with xxx', input: `token=xxxxxxxx&layers=a`, placeholders: ['xxxxxxxx'] },
  { name: 'URL-encoded angle-bracket placeholder', input: `/wms?token=%3CTOKEN%3E&layers=a`, placeholders: ['%3CTOKEN%3E'] },
  { name: 'Authorization: Bearer <TOKEN>', input: `curl -H 'Authorization: Bearer <TOKEN>' <SERVICE_URL>/layers`, placeholders: ['<TOKEN>'] },
  { name: 'Authorization: Bearer TOKEN', input: `Authorization: Bearer TOKEN`, placeholders: ['TOKEN'] },
  {
    name: 'Authorization: Bearer token (the literal word)',
    input: `curl -H 'Authorization: Bearer token' <SERVICE_URL>/layers`,
    placeholders: ['token'],
  },
  { name: 'placeholder password in a URL', input: `postgres://user:<PASSWORD>@host:5432/db`, placeholders: ['<PASSWORD>'] },
  { name: 'already redacted text', input: `<SERVICE_URL>/wms?token=<REDACTED>&layers=a -H 'x-api-key: <REDACTED>'` },
  { name: 'a host named like a credential with a port', input: `curl http://api-token:8080/health http://secret:8080/health ssh://password:22/x` },
  { name: 'docker -u with a user id and a group id', input: `docker run -u 1000:1000 -u app:app img` },
  { name: 'a word that ends in bearer', input: `the cupbearer abc123 and the standardbearer xyz789` },
  {
    name: 'placeholders in brackets that name the credential',
    input: `?token=<YOUR_TOKEN>&a=1 x-api-key: {{ secrets.API_KEY }} token=[TOKEN]`,
    placeholders: ['<YOUR_TOKEN>', '{{ secrets.API_KEY }}', '[TOKEN]'],
  },
  {
    name: 'a token added to a URL by concatenation with a variable',
    input:
      "L.tileLayer(parsedUrl + '?token=' + RASTER_TOKEN, { maxZoom: 18, bounds: [[31.5, 34.2], [33.3, 35.9]], tms: false })\n" +
      'requests.get(BASE + "/wms?token=" + TOKEN, params={"layers": "orthophoto-2023"}, timeout=10)\n' +
      "fetch(`${host}/wmts?token=` + token, { method: 'GET' })\n" +
      "const u = base + '?token='+TOKEN;",
  },
  { name: 'a concatenated placeholder literal', input: `url + '?token=' + '<YOUR_TOKEN>'`, placeholders: ['<YOUR_TOKEN>'] },
  { name: 'arrow functions on a credential name', input: `const ok = token => token.length > 0; const t = apiKey => apiKey.trim();` },
  { name: 'a bearer in prose followed by a full stop', input: `Use a Bearer token. bearer: header` },
  { name: 'a numbered placeholder', input: `?token=<TOKEN_2>&a=1`, placeholders: ['<TOKEN_2>'] },
  { name: 'a count after token', input: `token: 3 failed tries` },
  { name: 'a library name that starts with sk-', input: `the sk-learn-preprocessing-pipeline-v2 module` },
];

/**
 * The fake credential values of the positive cases, each one occurring in the input of some case and in none of the expected outputs:
 * tests that send the inputs through the whole service assert that none of these shows up anywhere afterwards.
 */
const CREDENTIAL_VALUES = [
  TOKEN,
  KEY,
  FAKE_JWT,
  LONG_CREDENTIAL,
  'hunter2hunter2',
  's3cr3t-pass',
  'YWRtaW46czNjcjN0LXBhc3M=',
  'sk-or-v1-0123456789abcdef0123456789abcdef',
  'AKIAIOSFODNN7EXAMPLE',
  'ghp_0123456789abcdefghijklmnopqrstuvwxyz',
];

export { CREDENTIAL_VALUES, FAKE_JWT, NEGATIVE_CASES, POSITIVE_CASES, type CredentialForm, type NegativeCase, type PositiveCase };
