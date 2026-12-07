/* eslint-disable @typescript-eslint/no-magic-numbers -- the HTTP status codes 401 and 403 are what the rules look for */
import { isObject } from './schemaUtils';
import type { AuthAnalysis, CorpusLike, ParsedRequest, Problem, SourceRef } from './types';

/**
 * Authentication rules (MAPCO-12503). The docs' authentication page says every request needs a `token`, sent as the `x-api-key` header or the `token`
 * query parameter, and that some services accept only one of the two. The rules look for 401/403 in the message, a request with no token, and a token that
 * is the literal placeholder of the docs. Nothing here reads a credential: the input is already redacted (`<REDACTED>`).
 */

const DEFAULT_AUTH_PATH = '/docs/MapColonies/authentication';

/** Names under which a token travels, as a query parameter or a header. `x-user-id` and the like are not tokens. */
const TOKEN_NAME = /^(?:token|x-api-key|api[_-]?key|apikey|access[_-]?token|authorization)$/i;

/** Where the docs say the token goes. */
interface AcceptedCredential {
  name: string;
  in: 'query' | 'header';
}

/** Where an OpenAPI document says the token goes: its `apiKey` security schemes, minus the ones that name the user (`x-user-id`). Empty when it says nothing. */
function acceptedCredentials(doc: Record<string, unknown>): AcceptedCredential[] {
  const components = isObject(doc['components']) ? doc['components'] : {};
  const schemes = isObject(components['securitySchemes']) ? components['securitySchemes'] : {};
  const accepted: AcceptedCredential[] = [];
  for (const scheme of Object.values(schemes)) {
    if (
      isObject(scheme) &&
      scheme['type'] === 'apiKey' &&
      typeof scheme['name'] === 'string' &&
      (scheme['in'] === 'query' || scheme['in'] === 'header') &&
      !/user|\bid$/i.test(scheme['name'])
    ) {
      accepted.push({ name: scheme['name'], in: scheme['in'] });
    }
  }
  return accepted;
}

/* ---------- the page to cite ---------- */

/** The authentication page of the Corpus: the one that explains `token` and `x-api-key`; the section about supplying the token is the anchor. */
function findAuthenticationSource(corpus: CorpusLike | undefined, override?: string): SourceRef {
  const pages = corpus?.pages ?? [];
  const page =
    pages.find((candidate) => candidate.path === override) ??
    pages.find((candidate) => /\/authentication$/i.test(candidate.path)) ??
    pages.find((candidate) => /^authentication$/i.test(candidate.title ?? ''));
  const section = page?.sections.find((candidate) => /supplying the token/i.test((candidate.headingPath ?? []).join(' ')));
  return {
    path: page?.path ?? override ?? DEFAULT_AUTH_PATH,
    ...(section?.anchor !== undefined ? { anchor: section.anchor } : {}),
    title: page?.title ?? 'Authentication',
    role: 'authentication',
  };
}

/* ---------- 401 / 403 in the message ---------- */

interface Mention {
  status?: number;
  keyword: string;
}

const STATUS_CODE = /(?<![\w.,/=:+-])(40[13])(?!\w|[.,]\d)/g;
/**
 * Words that say a message is about a failing request. A bare `forbidden`, `unauthorized` or `403` counts as an authentication error only next to one of them:
 * the OSM pages say "forbidden" for turn restrictions, and `403` is also a number.
 */
const ERROR_CUE =
  /\b(?:https?\/\d|http|status|errors?|returns?|returned|returning|responds?|responded|responses?|answers?|answered|i\s+get|getting|got|gives?|giving|gave|receive[ds]?|receiving|throws?|thrown|fail(?:s|ed|ing)?)\b|["'](?:message|error|detail|title)["']\s*:/i;
/** Hebrew has no `\b` in JS regexes: the cue words are matched as substrings (`אני מקבל 401`, `קיבלתי שגיאה 403`, `הבקשה מחזירה 401`). */
const HEBREW_CUE = /שגיא[הת]|מקבל|קיבל|מחזיר|החזיר|תשובה|סטטוס|נכשל|קוד|בקשה/;
/** A number the message counts or positions (`403 results`, `row 403`, `between 0 and 403`), or a forbidden thing that is not a response (`forbidden turn`). */
const COUNT_AFTER =
  /^\s*(?:features?|results?|rows?|records?|tiles?|items?|objects?|layers?|points?|pixels?|bytes|התוצאות|תוצאות|שורות|אריחים|רשומות|פריטים|שכבות|נקודות)/i;
const POSITION_BEFORE = /(?:\b(?:page|row|col(?:umn)?|level|zoom)\s+|\bbetween\s+\S+\s+and\s+)$/i;
const NOT_A_RESPONSE_AFTER = /^\s+(?:turns?|relations?|restrictions?|maneuvers?|manoeuvres?|routes?)\b/i;
const CUE_WINDOW = 60;
const JSON_STATUS_KEY = /["'](?:status|statusCode|status_code|code|error)["']\s*:\s*$/i;
const JSON_VALUE_POSITION = /:\s*$/;
const REASON_PHRASE = /^\s*(?:unauthori[sz]ed|forbidden)\b/i;
const KEYWORDS: { pattern: RegExp; status?: number; needsCue: boolean }[] = [
  { pattern: /\bunauthori[sz]ed\b/gi, status: 401, needsCue: true },
  { pattern: /\bnot\s+(?:authori[sz]ed|authenticated)\b/gi, status: 401, needsCue: false },
  { pattern: /\bforbidden\b/gi, status: 403, needsCue: true },
  { pattern: /\b(?:access|permission)\s+denied\b/gi, status: 403, needsCue: false },
  { pattern: /\b(?:invalid|expired|missing|wrong|bad)\s+(?:(?:x-)?api[- ]?key|token)\b/gi, needsCue: false },
  { pattern: /\bauthenti?cation\s+(?:failed|error|problem)\b/gi, needsCue: false },
  { pattern: /לא מורשה|אין הרשאה|אין לי הרשאה|גישה נדחתה/g, needsCue: false },
];

function hasCue(text: string, at: number, length: number): boolean {
  const around = text.slice(Math.max(0, at - CUE_WINDOW), at + length + CUE_WINDOW);
  return ERROR_CUE.test(around) || HEBREW_CUE.test(around);
}

function findMentions(text: string): Mention[] {
  const found: { mention: Mention; at: number }[] = [];
  for (const match of text.matchAll(STATUS_CODE)) {
    const before = text.slice(Math.max(0, match.index - CUE_WINDOW), match.index);
    const jsonValue = JSON_VALUE_POSITION.test(before) && !JSON_STATUS_KEY.test(before);
    const counted =
      COUNT_AFTER.test(text.slice(match.index + 3, match.index + 3 + 16)) ||
      POSITION_BEFORE.test(text.slice(Math.max(0, match.index - 24), match.index));
    const reasoned = REASON_PHRASE.test(text.slice(match.index + 3, match.index + 3 + 20)) || /(?:unauthori[sz]ed|forbidden)\s*$/i.test(before);
    if (!jsonValue && !counted && (reasoned || hasCue(text, match.index, 3))) {
      found.push({ mention: { status: Number(match[1]), keyword: match[1] ?? '' }, at: match.index });
    }
  }
  for (const { pattern, status, needsCue } of KEYWORDS) {
    for (const match of text.matchAll(pattern)) {
      const after = text.slice(match.index + match[0].length, match.index + match[0].length + 20);
      if (/^forbidden$/i.test(match[0]) && NOT_A_RESPONSE_AFTER.test(after)) {
        continue;
      }
      if (!needsCue || hasCue(text, match.index, match[0].length) || /\b40[13]\b/.test(text.slice(Math.max(0, match.index - 8), match.index))) {
        found.push({ mention: { ...(status !== undefined ? { status } : {}), keyword: match[0] }, at: match.index });
        break;
      }
    }
  }
  const mentions: Mention[] = [];
  for (const { mention } of found.sort((a, b) => a.at - b.at)) {
    if (!mentions.some((known) => known.keyword.toLowerCase() === mention.keyword.toLowerCase())) {
      mentions.push(mention);
    }
  }
  return mentions;
}

/* ---------- placeholders in the place of a token ---------- */

const REDACTED = /<REDACTED>/i;
/** `{{ apiKey }}`, `{{ secrets.API_KEY }}`: a template variable the reader fills in. */
const TEMPLATE_PLACEHOLDER = /^\{\{[^{}]*\}\}$/;
const BLANK_FILLER = /^(?:x{3,}|\*{3,}|\.{3,}|_{3,}|-{3,}|•+)$/i;
const PLACEHOLDER_WORDS = /\b(?:your|my|insert|replace|enter|paste|put|here|changeme|placeholder|example|sample|dummy)\b/i;
const BARE_PLACEHOLDERS = new Set([
  'token',
  'apikey',
  'key',
  'jwt',
  'secret',
  'accesstoken',
  'authtoken',
  'bearertoken',
  'apitoken',
  'tokenhere',
  'yourtoken',
]);

const BRACKETED = /^[<[{]([^<>[\]{}]{1,40})[>\]}]$/;
const WORD_SEGMENT = /^(?:[A-Z]+|[a-z]+|[A-Z][a-z]+)\d{0,2}$/;
const CREDENTIAL_WORD = /token|key|secret|jwt|credential|password|bearer|auth|your|here/i;
const MAX_PLACEHOLDER_DIGITS = 2;

/**
 * `<TOKEN>`, `[your api key]`, `{token_2}`: words in brackets. A value in brackets that looks like a random string (`<Q9w8E7r6T5y4>`) is a credential
 * somebody left inside the brackets, not a placeholder, so it is not one here either (the redaction library treats it the same way).
 */
function isBracketedPlaceholder(value: string): boolean {
  const inner = BRACKETED.exec(value)?.[1]?.trim();
  if (inner === undefined || inner.length === 0) {
    return false;
  }
  if (BLANK_FILLER.test(inner)) {
    return true;
  }
  const digits = inner.replace(/\D/g, '').length;
  return (
    digits <= MAX_PLACEHOLDER_DIGITS &&
    CREDENTIAL_WORD.test(inner) &&
    inner.split(/[\s_.-]+/).every((segment) => segment.length === 0 || WORD_SEGMENT.test(segment))
  );
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * A literal placeholder where a token belongs: `<TOKEN>`, `[token]`, `{token}`, `YOUR_TOKEN`, `<your api key>`, `xxxx`.
 * `known` are the placeholders the redaction library reported; they are matched as written.
 */
function isPlaceholderCredential(value: string, known: string[] = []): boolean {
  const bare = decoded(value)
    .trim()
    .replace(/^bearer\s+/i, '')
    .replace(/^["']|["']$/g, '');
  if (bare.length === 0 || REDACTED.test(bare)) {
    return false;
  }
  if (known.some((placeholder) => placeholder.toLowerCase() === bare.toLowerCase())) {
    return true;
  }
  if (isBracketedPlaceholder(bare) || TEMPLATE_PLACEHOLDER.test(bare) || BLANK_FILLER.test(bare)) {
    return true;
  }
  const words = bare.replace(/[_-]+/g, ' ');
  // a name with digits in it (`my-company-token-4f8a2c`) is more likely a real value than a placeholder
  return (
    BARE_PLACEHOLDERS.has(bare.toLowerCase().replace(/[^a-z]/g, '')) ||
    (!/\d/.test(bare) && PLACEHOLDER_WORDS.test(words) && /token|key|secret|jwt|credential|password/i.test(words))
  );
}

/* ---------- the request ---------- */

interface CredentialEntry {
  name: string;
  value: string;
  in: 'query' | 'header';
}

function credentialsOf(request: ParsedRequest): CredentialEntry[] {
  return [
    ...request.query.filter((param) => TOKEN_NAME.test(param.name)).map((param) => ({ name: param.name, value: param.value, in: 'query' as const })),
    ...request.headers
      .filter((header) => TOKEN_NAME.test(header.name))
      .map((header) => ({ name: header.name, value: header.value, in: 'header' as const })),
  ];
}

interface AuthContext {
  /** The message, after credential removal. */
  text: string;
  request?: ParsedRequest;
  /** The request goes to a MapColonies service (it matched a spec or an OGC endpoint, or its host is one the docs name), so the docs require a token. */
  serviceRequest: boolean;
  /** Where the matched spec says the token goes (empty or absent when it says nothing). */
  accepted?: AcceptedCredential[];
  placeholderCredentials?: string[];
  tokenPlaceholder: string;
  source: SourceRef;
}

function oneOf(accepted: AcceptedCredential[]): string {
  return accepted.map((entry) => (entry.in === 'header' ? `the \`${entry.name}\` header` : `the \`${entry.name}\` query parameter`)).join(' or ');
}

function analyzeAuth(context: AuthContext): { analysis: AuthAnalysis; problems: Problem[] } {
  const { request, source, tokenPlaceholder } = context;
  const mentions = findMentions(context.text);
  const problems: Problem[] = [];
  const hasStatus = (status: number): boolean => mentions.some((mention) => mention.status === status);

  const first = mentions[0];
  if (first !== undefined) {
    const forbidden = hasStatus(403) && !hasStatus(401);
    problems.push({
      type: 'auth_error_mentioned',
      location: 'message',
      name: first.keyword,
      expected: 'the token supplied as the x-api-key header or the token query parameter',
      actual: mentions.map((mention) => mention.keyword).join(', '),
      message: forbidden
        ? `The message reports ${first.keyword}: the service did not let the token in. The service recognised the request but the token's permissions do not cover it; permissions are granted per token, so whoever issued the token has to check what it allows.`
        : `The message reports ${first.keyword}: the service did not accept the token. The docs require a token on every request, sent as the \`x-api-key\` header or the \`token\` query parameter (some services accept only one of them), and a token can expire.`,
      source,
    });
  }

  let tokenSupplied: AuthAnalysis['tokenSupplied'] = 'no_request';
  if (request !== undefined) {
    const entries = credentialsOf(request);
    if (entries.length === 0) {
      tokenSupplied = 'none';
    } else if (entries.every((entry) => isPlaceholderCredential(entry.value, context.placeholderCredentials))) {
      tokenSupplied = 'placeholder';
    } else if (entries.some((entry) => REDACTED.test(entry.value))) {
      tokenSupplied = 'redacted';
    } else {
      tokenSupplied = entries[0]?.in ?? 'query';
    }

    const accepted = context.accepted ?? [];
    if (context.serviceRequest && tokenSupplied === 'none') {
      const canUseHeader = request.shape === 'curl' || request.headers.length > 0;
      // a raw URL cannot carry a header: prefer the query parameter where the API accepts one
      const preferred = canUseHeader ? accepted : [...accepted].sort((a, b) => Number(b.in === 'query') - Number(a.in === 'query'));
      const choice =
        preferred.length > 0 ? preferred : canUseHeader ? [{ name: 'x-api-key', in: 'header' as const }] : [{ name: 'token', in: 'query' as const }];
      const [way] = choice;
      problems.push({
        type: 'missing_credential',
        location: way?.in ?? 'query',
        name: way?.name ?? 'token',
        expected: `a token in ${oneOf(
          accepted.length > 0
            ? accepted
            : [
                { name: 'x-api-key', in: 'header' },
                { name: 'token', in: 'query' },
              ]
        )}`,
        actual: '',
        message: `The request sends no token, but the docs require one on every request. Add ${
          way?.in === 'header'
            ? `the header \`${way.name}: ${tokenPlaceholder}\``
            : `the query parameter \`${way?.name ?? 'token'}=${tokenPlaceholder}\``
        }${accepted.length === 0 && !canUseHeader ? ` (or send the request with curl and the \`x-api-key: ${tokenPlaceholder}\` header)` : ''}.`,
        source,
      });
    } else if (context.serviceRequest && (tokenSupplied === 'query' || tokenSupplied === 'header' || tokenSupplied === 'redacted')) {
      // what the docs say when the spec says nothing: the authentication page names these two
      const documented: AcceptedCredential[] =
        accepted.length > 0
          ? accepted
          : [
              { name: 'x-api-key', in: 'header' },
              { name: 'token', in: 'query' },
            ];
      const usedWrongPlace = entries.every(
        (entry) => !documented.some((way) => way.in === entry.in && way.name.toLowerCase() === entry.name.toLowerCase())
      );
      if (usedWrongPlace) {
        const used = entries[0];
        problems.push({
          type: 'missing_credential',
          location: used?.in ?? 'header',
          name: used?.name ?? '',
          expected: `a token in ${oneOf(documented)}`,
          actual: used !== undefined ? `${used.in === 'header' ? 'header' : 'query parameter'} ${used.name}` : '',
          message: `${accepted.length > 0 ? 'This API reads the token' : 'The docs say the token is read'} only from ${oneOf(documented)}, not from ${used?.in === 'header' ? 'the header' : 'the query parameter'} \`${used?.name ?? ''}\`, so the request arrives without a token.`,
          source,
        });
      }
    }
    if (tokenSupplied === 'placeholder') {
      const used = entries.find((entry) => isPlaceholderCredential(entry.value, context.placeholderCredentials));
      problems.push({
        type: 'placeholder_credential',
        location: used?.in ?? 'query',
        name: used?.name ?? 'token',
        expected: 'the real token you were given',
        actual: used?.value ?? '',
        message: `The ${used?.in === 'header' ? 'header' : 'query parameter'} \`${used?.name ?? 'token'}\` holds the placeholder \`${used?.value ?? ''}\` from the docs instead of a token, so the service sees no valid credential. Replace it with the token you were given (and do not paste it here).`,
        source,
      });
    }
  }

  return {
    analysis: {
      mentions,
      tokenSupplied,
      tokenRequired: context.serviceRequest && request !== undefined,
      permissionIssue: hasStatus(403),
    },
    problems,
  };
}

export { acceptedCredentials, analyzeAuth, findAuthenticationSource, findMentions, isPlaceholderCredential, credentialsOf, TOKEN_NAME };
export type { AcceptedCredential, AuthContext };
