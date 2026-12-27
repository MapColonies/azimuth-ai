/* eslint-disable @typescript-eslint/no-magic-numbers -- string scanning: character offsets and the -1 sentinel of indexOf */
import { findJsonRegion, MAX_REGION_ATTEMPTS, parseBodyText } from './json';
import { tokenizeCommand } from './shell';
import type { HeaderEntry, ParsedRequest, ParseResult, QueryParam, RequestBody, UnsupportedRequest } from './types';

/** Messages are limited well below this by the engine; the cap only bounds the work on hostile input. */
const MAX_INPUT_LENGTH = 100_000;
/** The services take a handful of parameters; anything beyond this is not read. */
const MAX_QUERY_PARAMS = 500;
/** Only the first few `curl` words are tried as the start of a command. */
const MAX_CURL_CANDIDATES = 8;

/** Links to the docs themselves are not requests. */
const IGNORED_HOSTS = [/(^|\.)github\.(io|com)(:\d+)?$/i, /(^|\.)atlassian\.net$/i];

type UnsupportedReason = UnsupportedRequest['reason'];

const ONLY_SUPPORTED = 'Only raw URLs, curl commands and JSON bodies can be checked.';

function unsupportedMessage(reason: UnsupportedReason): string {
  switch (reason) {
    case 'xml_body':
      return 'The request has an XML body. Checking XML bodies against the OpenAPI specs is not supported yet.';
    case 'fetch_snippet':
      return `The request is written as a fetch() code snippet. ${ONLY_SUPPORTED}`;
    case 'axios_snippet':
      return `The request is written as an axios code snippet. ${ONLY_SUPPORTED}`;
    case 'code_snippet':
      return `The request is written as a code snippet. ${ONLY_SUPPORTED}`;
  }
}

function unsupported(reason: UnsupportedReason): UnsupportedRequest {
  return { kind: 'unsupported', reason, message: unsupportedMessage(reason) };
}

interface Snippet {
  index: number;
  reason: 'fetch_snippet' | 'axios_snippet' | 'code_snippet';
}

function detectSnippet(input: string): Snippet | undefined {
  const patterns: { pattern: RegExp; reason: Snippet['reason'] }[] = [
    { pattern: /\bfetch\s*\(\s*(?:[`'"]|[A-Za-z_$][\w$.]*\s*[,)])/, reason: 'fetch_snippet' },
    { pattern: /\baxios(?:\.(?:get|post|put|patch|delete|request|head))?\s*[.(]/, reason: 'axios_snippet' },
    {
      pattern: /\bnew\s+XMLHttpRequest\b|\$\.(?:ajax|get|post)\s*\(|\brequests\.(?:get|post|put|patch|delete)\s*\(|\bhttp\.request\s*\(/,
      reason: 'code_snippet',
    },
  ];
  let best: Snippet | undefined;
  for (const { pattern, reason } of patterns) {
    const match = pattern.exec(input);
    if (match !== null && (best === undefined || match.index < best.index)) {
      best = { index: match.index, reason };
    }
  }
  return best;
}

interface Range {
  start: number;
  end: number;
}

interface XmlBlock {
  index: number;
  /** The text the block starts with, enough to tell an HTML or error page from a request body. */
  head: string;
}

/** How many opening tags are tried as the start of an XML document; bounds the work on hostile input. */
const MAX_XML_CANDIDATES = 50;
const MAX_XML_SPAN = 5000;

/**
 * Finds the first XML document in the message: a fenced xml/soap block, an XML declaration at the start of a line, or an element with its closing tag.
 * Anything inside the JSON body or the URL (`inside`) is a string value, not a document.
 */
function findXmlBlock(input: string, inside: Range[] = []): XmlBlock | undefined {
  const isInside = (index: number): boolean => inside.some((range) => index >= range.start && index < range.end);
  const candidates: number[] = [];
  const fence = /```\s*(?:xml|soap)\b/i.exec(input);
  if (fence !== null) {
    candidates.push(fence.index);
  }
  const declaration = /^[ \t]*<\?xml\b/im.exec(input);
  if (declaration !== null && !isInside(declaration.index)) {
    candidates.push(declaration.index + declaration[0].indexOf('<'));
  }
  const open = /<([A-Za-z][\w.-]*(?::[\w.-]+)?)(?:\s[^<>]*)?>/g;
  let tries = 0;
  for (let match = open.exec(input); match !== null && tries < MAX_XML_CANDIDATES; match = open.exec(input)) {
    tries += 1;
    if (isInside(match.index)) {
      continue;
    }
    const closing = input.indexOf(`</${match[1]}`, open.lastIndex);
    if (closing !== -1 && closing - open.lastIndex <= MAX_XML_SPAN) {
      candidates.push(match.index);
      break;
    }
  }
  if (candidates.length === 0) {
    return undefined;
  }
  const index = Math.min(...candidates);
  return { index, head: input.slice(index, index + 80) };
}

/** What an HTML or error page starts with, once a code fence and an XML declaration are skipped. */
const RESPONSE_PAGE = /^<(?:!doctype|html|head|body|(?:[\w-]+:)?[\w-]*(?:error|exception|fault)[\w-]*)\b/i;

function isResponsePage(head: string): boolean {
  return RESPONSE_PAGE.test(head.replace(/^```\s*(?:xml|soap)?\s*/i, '').replace(/^<\?xml\b[^>]*\?>\s*/i, ''));
}
const RESPONSE_CUE =
  /\b(?:responses?|responded|error|errors|returns?|returned|answers?|repl(?:y|ied)|result|results|output|gets?|got|receiv\w*|status|exception|fail\w*|40\d|50\d)\b|שגיאה|תשובה|תגובה|קיבלתי/i;
/** Words that say the XML is what the service sent back, as opposed to a question word such as "fails" or "400" that a failing request is described with. */
const STRONG_RESPONSE_CUE = /\b(?:responses?|responded|returned|answers?|repl(?:y|ied)|output|receiv\w*)\b/i;
/** Phrases that describe what the user got, which "with this body" or "send" in the same breath outweighs. */
const GOT_CUE = new RegExp(
  [
    String.raw`\b(?:gets?|got|getting)\s+(?:back|this|the|an?|following|these)\b`,
    String.raw`\b(?:gets?|got)\s*:`,
    String.raw`\bstatus\s*:?\s*[1-5]\d\d\b`,
    String.raw`\b(?:error|exception)\s*:`,
    String.raw`\bfail\w*\s+with\b`,
    'שגיאה|תשובה|תגובה|קיבלתי',
  ].join('|'),
  'i'
);
/** Words that say the XML is what the user sends. */
const BODY_CUE = /\b(?:body|payload|send(?:ing)?)\b/i;
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** What the request in the message covers, so the XML is judged by what sits between the request and the XML, not by the question around the request. */
interface RequestContext {
  /** Where the request's URL and JSON body end. */
  ranges: Range[];
  method?: string;
  /** A request has one body: when a JSON body was found, XML next to it is something else (usually the pasted answer). */
  hasJsonBody: boolean;
}

/**
 * Pasted errors are often HTML or XML pages. The XML only counts as the request's body when it is not introduced as something the service sent back:
 * only the text between the request and the XML is looked at, and XML right after a POST/PUT/PATCH is the request's body unless it is called a response.
 */
function xmlIsRequestBody(input: string, block: XmlBlock, context?: RequestContext): boolean {
  if (/content-type\s*:\s*['"]?(?:application|text)\/(?:[\w.+-]*\+)?xml/i.test(input)) {
    return true;
  }
  if (isResponsePage(block.head)) {
    return false;
  }
  if (context?.hasJsonBody === true) {
    return false;
  }
  if (context?.method !== undefined && !BODY_METHODS.has(context.method)) {
    return false; // GET, HEAD and DELETE requests take no body, so the XML is something else
  }
  const requestEnd = Math.max(0, ...(context?.ranges ?? []).filter((range) => range.end <= block.index).map((range) => range.end));
  const gap = input.slice(Math.max(requestEnd, block.index - 200), block.index);
  if (STRONG_RESPONSE_CUE.test(gap)) {
    return false;
  }
  if (context !== undefined && BODY_CUE.test(gap)) {
    return true; // "request body:" before or after the request
  }
  if (GOT_CUE.test(gap)) {
    return false;
  }
  if (requestEnd > 0 && context?.method !== undefined && BODY_METHODS.has(context.method)) {
    // right after a POST/PUT/PATCH the XML is most likely its body, whatever the question around it says ("fails", "returns 400")
    return true;
  }
  return !RESPONSE_CUE.test(gap);
}

/** A URL in code (after a declaration, an assignment or an opening call on its line) is a snippet, a URL in prose is not. */
function isCodeContext(input: string, index: number): boolean {
  const before = input.slice(input.lastIndexOf('\n', index - 1) + 1, index);
  return /\b(?:const|let|var)\b|[=(]\s*['"`]?$/.test(before);
}

interface UrlParts {
  host?: string;
  path: string;
  query: QueryParam[];
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

function parseQueryString(queryString: string): QueryParam[] {
  return queryString
    .split('&', MAX_QUERY_PARAMS)
    .filter((part) => part.length > 0)
    .map((part) => {
      const equals = part.indexOf('=');
      return equals === -1 ? { name: decode(part), value: '' } : { name: decode(part.slice(0, equals)), value: decode(part.slice(equals + 1)) };
    });
}

function parseUrlParts(raw: string): UrlParts | undefined {
  // every class can match a newline and the fragment takes the rest, so the match never backtracks over the host/path split
  const match = /^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#[\s\S]*)?$/i.exec(raw.trim());
  if (match === null) {
    return undefined;
  }
  const host = match[2];
  const path = (match[3] ?? '').replace(/\/{2,}/g, '/').replace(/(.)\/+$/, '$1');
  return {
    ...(host !== undefined && host.length > 0 ? { host } : {}),
    path: path.length > 0 ? path : '/',
    query: parseQueryString(match[4] ?? ''),
  };
}

function looksLikeUrl(token: string): boolean {
  return /^(?:https?:\/\/|<[^<>\s]+>\/|\/[\w{<-]|[\w.-]+(?::\d+)?\/|localhost\b|[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:[/?]|$))/i.test(token);
}

function isIgnoredHost(host: string | undefined): boolean {
  return host !== undefined && IGNORED_HOSTS.some((pattern) => pattern.test(host));
}

const SHORT_OPTIONS_WITH_ARGUMENT = new Set('XHduoAebcmwFTxEKryYzCDPQtU'.split(''));
const LONG_OPTIONS_WITH_ARGUMENT = new Set([
  'request',
  'header',
  'data',
  'data-raw',
  'data-binary',
  'data-ascii',
  'data-urlencode',
  'json',
  'user',
  'output',
  'user-agent',
  'referer',
  'cookie',
  'cookie-jar',
  'max-time',
  'connect-timeout',
  'write-out',
  'form',
  'form-string',
  'upload-file',
  'proxy',
  'cert',
  'key',
  'cacert',
  'capath',
  'retry',
  'retry-delay',
  'retry-max-time',
  'resolve',
  'connect-to',
  'url',
  'url-query',
  'oauth2-bearer',
  'request-target',
  'config',
  'dump-header',
  'limit-rate',
  'proxy-user',
]);
const BODY_OPTIONS = new Set(['d', 'data', 'data-raw', 'data-binary', 'data-ascii', 'json']);

interface CurlOptions {
  method?: string;
  headers: HeaderEntry[];
  dataParts: string[];
  json: boolean;
  forms: string[];
  /** `--url-query` values, already encoded. */
  urlQueries: string[];
  getMode: boolean;
  head: boolean;
  urls: string[];
  positional: string[];
}

function addHeader(headers: HeaderEntry[], raw: string): void {
  const colon = raw.indexOf(':');
  if (colon > 0) {
    headers.push({ name: raw.slice(0, colon).trim(), value: raw.slice(colon + 1).trim() });
  }
}

/**
 * The encoded form of a `--data-urlencode` / `--url-query` argument: `content`, `=content`, `name=content` (the content is encoded, the name is not)
 * and the file forms `@file` / `name@file`, whose content cannot be read here and so is stood in for by a placeholder.
 */
function urlEncodeArgument(argument: string): string {
  const equals = argument.indexOf('=');
  if (equals === -1) {
    const at = argument.indexOf('@');
    if (at === -1) {
      return encodeURIComponent(argument);
    }
    return at === 0 ? encodeURIComponent('<FILE_CONTENT>') : `${argument.slice(0, at)}=${encodeURIComponent('<FILE_CONTENT>')}`;
  }
  return equals === 0 ? encodeURIComponent(argument.slice(1)) : `${argument.slice(0, equals)}=${encodeURIComponent(argument.slice(equals + 1))}`;
}

function applyOption(options: CurlOptions, name: string, value: string): void {
  if (name === 'X' || name === 'request') {
    options.method = value.toUpperCase();
  } else if (name === 'H' || name === 'header') {
    addHeader(options.headers, value);
  } else if (name === 'data-urlencode') {
    options.dataParts.push(urlEncodeArgument(value));
  } else if (name === 'url-query') {
    options.urlQueries.push(value.startsWith('+') ? value.slice(1) : urlEncodeArgument(value));
  } else if (BODY_OPTIONS.has(name)) {
    options.dataParts.push(value);
    if (name === 'json') {
      options.json = true;
    }
  } else if (name === 'F' || name === 'form' || name === 'form-string') {
    options.forms.push(value);
  } else if (name === 'url') {
    options.urls.push(value);
  } else if (name === 'oauth2-bearer') {
    options.headers.push({ name: 'Authorization', value: `Bearer ${value}` });
  } else if (name === 'u' || name === 'user') {
    options.headers.push({ name: 'Authorization', value: 'Basic <REDACTED>' });
  }
}

function readCurlOptions(tokens: string[]): CurlOptions {
  const options: CurlOptions = {
    headers: [],
    dataParts: [],
    json: false,
    forms: [],
    urlQueries: [],
    getMode: false,
    head: false,
    urls: [],
    positional: [],
  };
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
      if (name === 'get') {
        options.getMode = true;
      } else if (name === 'head') {
        options.head = true;
      } else if (LONG_OPTIONS_WITH_ARGUMENT.has(name)) {
        if (equals === -1) {
          index += 1;
          applyOption(options, name, tokens[index] ?? '');
        } else {
          applyOption(options, name, token.slice(equals + 1));
        }
      }
    } else if (token.startsWith('-') && token.length > 1) {
      // one or more short flags, the last of which may take the next token (or the rest of this one) as its argument
      for (let position = 1; position < token.length; position += 1) {
        const flag = token.charAt(position);
        if (SHORT_OPTIONS_WITH_ARGUMENT.has(flag)) {
          const attached = token.slice(position + 1);
          if (attached.length > 0) {
            applyOption(options, flag, attached);
          } else {
            index += 1;
            applyOption(options, flag, tokens[index] ?? '');
          }
          break;
        }
        if (flag === 'G') {
          options.getMode = true;
        } else if (flag === 'I') {
          options.head = true;
        }
      }
    } else if (!/^[`'"]+$/.test(token)) {
      options.positional.push(token.replace(/[`]+$/, ''));
    }
  }
  return options;
}

function parseCurlAt(input: string, start: number): ParsedRequest | UnsupportedRequest | undefined {
  const { tokens } = tokenizeCommand(input, start);
  const first = tokens[1];
  if (first !== undefined && !first.startsWith('-') && !looksLikeUrl(first)) {
    return undefined; // "I tried curl and got a 404": the word curl in prose
  }
  const options = readCurlOptions(tokens);
  const urlText = [...options.urls, ...options.positional].find((token) => looksLikeUrl(token));
  if (urlText === undefined) {
    return undefined;
  }
  const parts = parseUrlParts(urlText);
  if (parts === undefined || isIgnoredHost(parts.host)) {
    return undefined;
  }

  const contentTypeHeader = options.headers.find((header) => header.name.toLowerCase() === 'content-type')?.value;
  if (contentTypeHeader !== undefined && /xml/i.test(contentTypeHeader)) {
    return unsupported('xml_body');
  }
  const contentType = contentTypeHeader ?? (options.json ? 'application/json' : undefined);

  const query = [...parts.query, ...options.urlQueries.flatMap((part) => parseQueryString(part))];
  let body: RequestBody | undefined;
  const bodyText = options.dataParts.join(options.json ? '' : '&');
  if (options.getMode && options.dataParts.length > 0) {
    query.push(...parseQueryString(bodyText));
  } else if (options.dataParts.length > 0) {
    if (/^<(?![A-Za-z][A-Za-z0-9_ -]*>$)/.test(bodyText.trim())) {
      return unsupported('xml_body');
    }
    body = bodyText.startsWith('@')
      ? { raw: bodyText, fromFile: true, ...(contentType !== undefined ? { contentType } : {}) }
      : parseBodyText(bodyText, contentType);
  } else if (options.forms.length > 0) {
    body = { raw: options.forms.join('&'), contentType: contentType ?? 'multipart/form-data', jsonError: 'multipart form data' };
  }

  let method = options.method;
  let methodInferred = false;
  if (method === undefined) {
    methodInferred = true;
    if (options.head) {
      method = 'HEAD';
    } else if (body !== undefined && !options.getMode) {
      method = 'POST';
    } else {
      method = 'GET';
    }
  }

  return {
    kind: 'request',
    shape: 'curl',
    method,
    ...(methodInferred ? { methodInferred } : {}),
    url: urlText,
    ...(parts.host !== undefined ? { host: parts.host } : {}),
    path: parts.path,
    query,
    headers: options.headers,
    ...(body !== undefined ? { body } : {}),
  };
}

function findCurlStarts(input: string): number[] {
  const starts: number[] = [];
  const pattern = /(?:^|[\s`'"$>(])(curl(?:\.exe)?)(?=\s)/gi;
  for (let match = pattern.exec(input); match !== null; match = pattern.exec(input)) {
    starts.push(match.index + match[0].length - match[1]!.length);
  }
  return starts;
}

interface UrlCandidate {
  start: number;
  end: number;
  text: string;
  method?: string;
}

/** Reads a URL starting at `start`: stops at whitespace or a quote, but keeps `{...}`/`[...]` groups (unencoded JSON values) together. */
function consumeUrl(input: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < input.length) {
    const char = input.charAt(index);
    if (char === '{' || char === '[') {
      depth += 1;
    } else if (char === '}' || char === ']') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && (/\s/.test(char) || char === "'" || char === '"' || char === '`')) {
      break;
    }
    index += 1;
  }
  return index;
}

const PROSE_WORD =
  /(?:^|\s)(?:and|then|i|i'm|the|tried|also|but|it|is|are|was|with|to|a|an|or|that|so|when|if|too|this|my|we|you|את|של|אבל|גם|ואז|וגם|ואני)(?=\s|$)/i;

/** An unencoded space in a query value (`?query=beit sefer&limit=abc`) does not end the URL when a later parameter follows on the same line. */
function extendOverSpaces(input: string, start: number, end: number): number {
  let result = end;
  const tail = /^(?:[ \t]+[^\s&'"`]+){0,4}[ \t]+[^\s'"`]*&[\w.-]+=[^\s'"`]*/;
  for (let round = 0; round < 3 && input.slice(start, result).includes('?'); round += 1) {
    const more = tail.exec(input.slice(result, result + 300));
    if (more === null || PROSE_WORD.test(more[0].slice(0, more[0].lastIndexOf('&')))) {
      break; // function words mean the user went back to writing, not that the query value has spaces
    }
    result += more[0].length;
  }
  return result;
}

/**
 * A URL inside the opening tag of an element or declaration is an attribute value (`xmlns`, `schemaLocation`), not a request.
 * The offsets asked about must not decrease: the input is read forward once, so a message with many URLs and no tags stays linear.
 */
function markupTagTracker(input: string): (index: number) => boolean {
  let read = 0;
  let open = -1;
  let close = -1;
  return (index) => {
    for (; read < index; read += 1) {
      const char = input.charAt(read);
      if (char === '<') {
        open = read;
      } else if (char === '>') {
        close = read;
      }
    }
    return open !== -1 && open > close && index - open <= MAX_XML_SPAN && /^<[A-Za-z?!][^\s<>]*\s/.test(input.slice(open, index));
  };
}

function findUrlCandidate(input: string, ignore: { start: number; end: number }[] = []): UrlCandidate | undefined {
  const pattern = /https?:\/\/|<[A-Za-z0-9][\w-]*>(?=\/)|(?<![^\s'"`([])\/(?=[\w{<-])/gi;
  const insideMarkupTag = markupTagTracker(input);
  for (let match = pattern.exec(input); match !== null; match = pattern.exec(input)) {
    const start = match.index;
    if (ignore.some((range) => start >= range.start && start < range.end)) {
      continue;
    }
    const end = extendOverSpaces(input, start, consumeUrl(input, start));
    if (insideMarkupTag(start)) {
      pattern.lastIndex = Math.max(pattern.lastIndex, end);
      continue;
    }
    const text = input.slice(start, end).replace(/[.,;:!?)\]]+$/, '');
    if (text.length === 0) {
      continue;
    }
    const parts = parseUrlParts(text);
    // `/docs/...` is a route of the portal, not of a service
    const portalRoute = parts !== undefined && parts.host === undefined && /^\/docs(?:\/|$)/i.test(parts.path);
    if (parts === undefined || portalRoute || isIgnoredHost(parts.host) || (parts.host === undefined && parts.path === '/')) {
      pattern.lastIndex = Math.max(pattern.lastIndex, end);
      continue;
    }
    const before = input.slice(Math.max(0, start - 30), start);
    const methodMatch = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*:?\s*['"`]?$/.exec(before);
    return { start, end: start + text.length, text, ...(methodMatch !== null ? { method: methodMatch[1] } : {}) };
  }
  return undefined;
}

interface BareRequest {
  request: ParsedRequest;
  bodyRegion?: Range;
  /** The URL and the body, where they are in the message. */
  ranges: Range[];
}

function parseBareRequest(input: string): BareRequest | undefined {
  // a JSON value written straight after `=` belongs to the URL (`?geo_context={"bbox":[...]}`); any other JSON region is the body,
  // and URLs inside it (a webhook url field) are not the request
  const budget = { attempts: MAX_REGION_ATTEMPTS };
  let region = findJsonRegion(input, { budget });
  while (region !== undefined && input.charAt(region.start - 1) === '=') {
    region = findJsonRegion(input, { from: region.end, budget });
  }
  const candidate = findUrlCandidate(input, region !== undefined ? [region] : []);
  const body = region !== undefined ? parseBodyText(region.text) : undefined;

  if (candidate !== undefined) {
    const parts = parseUrlParts(candidate.text);
    if (parts === undefined) {
      return undefined;
    }
    const method = candidate.method ?? (body !== undefined ? 'POST' : undefined);
    const request: ParsedRequest = {
      kind: 'request',
      shape: 'url',
      ...(method !== undefined ? { method } : {}),
      ...(candidate.method === undefined && body !== undefined ? { methodInferred: true } : {}),
      url: candidate.text,
      ...(parts.host !== undefined ? { host: parts.host } : {}),
      path: parts.path,
      query: parts.query,
      headers: [],
      ...(body !== undefined ? { body } : {}),
    };
    // a service path in prose, with no host, query, method or body, is a mention and not a request
    if (parts.host === undefined && parts.query.length === 0 && method === undefined) {
      return undefined;
    }
    return {
      request,
      ...(region !== undefined ? { bodyRegion: region } : {}),
      ranges: [{ start: candidate.start, end: candidate.end }, ...(region !== undefined ? [region] : [])],
    };
  }

  if (body !== undefined && region !== undefined) {
    return { request: { kind: 'request', shape: 'json', query: [], headers: [], body }, bodyRegion: region, ranges: [region] };
  }
  return undefined;
}

/** A curl command with no `-d` may be followed (or preceded) by the XML body it is sent with. */
function declineXmlAfterCurl(input: string, start: number, request: ParsedRequest): ParsedRequest | UnsupportedRequest {
  const ranges = [{ start, end: tokenizeCommand(input, start).end }];
  const xml = findXmlBlock(input, ranges);
  return xml !== undefined &&
    xmlIsRequestBody(input, xml, { ranges, hasJsonBody: false, ...(request.method !== undefined ? { method: request.method } : {}) })
    ? unsupported('xml_body')
    : request;
}

/**
 * Extracts at most one request from a user message.
 *
 * Accepted: a raw URL (absolute, with a `<PLACEHOLDER>` host, or a path with a query), a curl command (method, URL, headers, `-d`/`--data*`/`--json` bodies,
 * line continuations and quoting) and a JSON body (fenced or bare). A URL that sits next to a JSON body is read as one request with that body.
 * XML bodies and fetch/axios/other code snippets return `{ kind: 'unsupported', reason }`.
 * Credentials arrive already replaced by `<REDACTED>`; bare `<REDACTED>` values inside JSON bodies are read as strings.
 * When the message holds several requests, the first one wins.
 */
function parseRequest(text: string): ParseResult {
  const input = text.slice(0, MAX_INPUT_LENGTH).replace(/\r\n/g, '\n');
  const curlStarts = findCurlStarts(input);

  const snippet = detectSnippet(input);
  if (snippet !== undefined && (curlStarts[0] === undefined || snippet.index < curlStarts[0])) {
    // a raw URL that comes first and is not part of the code is the request; the snippet is something else the user mentions
    const before = findUrlCandidate(input.slice(0, snippet.index));
    if (before === undefined || isCodeContext(input, before.start)) {
      return unsupported(snippet.reason);
    }
  }

  for (const start of curlStarts.slice(0, MAX_CURL_CANDIDATES)) {
    const parsed = parseCurlAt(input, start);
    if (parsed !== undefined) {
      return parsed.kind === 'request' && parsed.body === undefined && parsed.method !== undefined && BODY_METHODS.has(parsed.method)
        ? declineXmlAfterCurl(input, start, parsed)
        : parsed;
    }
  }

  const bare = parseBareRequest(input);
  const xml = findXmlBlock(input, bare?.ranges);
  if (
    xml !== undefined &&
    (bare === undefined
      ? !isResponsePage(xml.head)
      : xmlIsRequestBody(input, xml, {
          ranges: bare.ranges,
          hasJsonBody: bare.bodyRegion !== undefined,
          ...(bare.request.method !== undefined ? { method: bare.request.method } : {}),
        }))
  ) {
    return unsupported('xml_body');
  }
  return bare?.request ?? { kind: 'none' };
}

export { parseRequest, parseUrlParts, parseQueryString };
export type { UrlParts };
