import { acceptedCredentials, analyzeAuth, findAuthenticationSource, TOKEN_NAME } from './auth';
import { createRequestChecker, type RequestChecker } from './checkRequest';
import { addSpecEndpoints, buildHostKnowledge, isGenericPlaceholder, isPlaceholderHost, placeholderKey, type HostKnowledge } from './hostKnowledge';
import { checkHost, docsHostProblem, isDocsHost } from './hostRules';
import { matchSpec } from './matchSpec';
import { checkOgcRequest, type OgcFinding } from './ogcCheck';
import { normalizeRequestText } from './ogcMine';
import { suggestOgcRequest } from './ogcSuggest';
import { OGC_TABLE } from './ogcTable';
import type { OgcTable } from './ogcTypes';
import { parseRequest } from './parseRequest';
import { suggestRequest } from './suggestRequest';
import type { CheckResult, ParsedRequest, Problem, RequestCheckOptions, SourceRef, SpecInput } from './types';

/**
 * The request check plus the rules of MAPCO-12503: authentication (401/403, missing or placeholder token), wrong host, and OGC key-value requests
 * (WMTS, WFS, CSW) for services that have no OpenAPI spec. It wraps `createRequestChecker` (MAPCO-12498) and returns the same `CheckResult`, with the
 * problems of the rules added to `problems`, `sources` listing the docs pages to cite, and `ogc` / `auth` filled in.
 */

interface RulesChecker {
  /** The request checker of MAPCO-12498, for callers that want the OpenAPI check alone. */
  base: RequestChecker;
  /** Parse, check against the specs, apply the rules, and suggest. Never throws on any text. */
  check: (text: string) => CheckResult;
  /** The host placeholder used in suggestions for a spec. */
  hostPlaceholder: RequestChecker['hostPlaceholder'];
  /** The OGC table the rules check against. */
  ogcTable: OgcTable;
}

interface RulesOptions extends RequestCheckOptions {
  /** The table mined from the Corpus (`mineOgcTableOrFallback`); the checked-in `OGC_TABLE` when not given. */
  ogcTable?: OgcTable;
}

const DEFAULT_TOKEN = '<TOKEN>';
const URL_IN_TEXT = /https?:\/\/([^\s/'"<>)\]]+)(\/[^\s'"<>)\]`]*)?/gi;
/** What a person writes in front of a URL they send: `curl`, `wget`, `GET`, `fetch(`. */
/** How far back from a URL to look for `curl`, `GET`, ... */
const CONTEXT_CHARS = 60;
const SENDING_CONTEXT = /(?:\b(?:curl|wget|GET|POST|PUT|PATCH|DELETE|HEAD)\b|fetch\s*\(|axios\S*\s*\()[^\n]{0,40}$/i;
const BASE_URL_PREFIX = /^\/[\w-]+\/(?=docs\/|api\/)/;

function dedupe(sources: SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    const key = `${source.role}|${source.path}|${source.anchor ?? ''}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/** The problems a corrected request fixes. The others (a 401/403 reported, a placeholder where the token goes) are the API Consumer's to act on, not the request's text. */
const REPAIRABLE: Problem['type'][] = ['missing_credential', 'wrong_host', 'docs_host_as_api', 'insecure_scheme', 'missing_prefix'];

/** The suggestion is the request the API Consumer already wrote: same host, path and parameters, token included. */
function sameRequest(suggestion: string, request: ParsedRequest): boolean {
  const built = parseRequest(suggestion);
  if (built.kind !== 'request' || request.headers.some((header) => TOKEN_NAME.test(header.name))) {
    return false;
  }
  const pairs = (query: ParsedRequest['query']): string =>
    query
      .map((param) => `${param.name.toLowerCase()}=${param.value.toLowerCase()}`)
      .sort()
      .join('&');
  return (
    (built.host ?? '').toLowerCase() === (request.host ?? '').toLowerCase() &&
    (built.path ?? '') === (request.path ?? '') &&
    pairs(built.query) === pairs(request.query)
  );
}

function withoutNoSuggestion(result: CheckResult): CheckResult {
  const copy = { ...result };
  delete copy.noSuggestion;
  return copy;
}

function hostNameOf(host: string): string {
  return host
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .toLowerCase();
}

function withHost(request: ParsedRequest, placeholder: string): ParsedRequest {
  const url = request.url !== undefined && request.host !== undefined ? request.url.replace(request.host, placeholder) : request.url;
  return { ...request, host: placeholder, ...(url !== undefined ? { url } : {}) };
}

function createRulesChecker(specs: SpecInput[], options: RulesOptions = {}): RulesChecker {
  const base = createRequestChecker(specs, options);
  const table = options.ogcTable ?? OGC_TABLE;
  const tokenPlaceholder = options.tokenPlaceholder ?? DEFAULT_TOKEN;
  const knowledge: HostKnowledge = buildHostKnowledge(options.corpus);
  addSpecEndpoints(knowledge, base.index, base.hostPlaceholder);
  /** Hosts the docs write only in the OGC examples taken from other projects (a public demo server): the docs do not say they take a MapColonies token. */
  const thirdPartyHosts = new Set(
    table.services
      .flatMap((service) => service.examples)
      .flatMap((example) => (example.host !== undefined && !isPlaceholderHost(example.host) ? [hostNameOf(example.host)] : []))
      .filter((name) => !knowledge.realHosts.has(name))
  );
  const authSource = findAuthenticationSource(options.corpus, options.authenticationPath);

  /** A URL on the docs site that is used as a request: sent with curl, GET, ..., or its path is an endpoint of a spec or an OGC request. Rewritten to the right host. */
  const rewriteDocsHostUrl = (text: string): { text: string; problem: Problem } | undefined => {
    for (const match of text.matchAll(URL_IN_TEXT)) {
      const [url, host = '', pathAndQuery = ''] = match;
      if (!isDocsHost(host, options.docsHosts)) {
        continue;
      }
      const [path = '', query = ''] = pathAndQuery.split(/\?(.*)/s);
      const found = matchSpec(path, base.index);
      const before = text.slice(Math.max(0, match.index - CONTEXT_CHARS), match.index);
      const ogc = /(?:^|[&?])(?:service|request)=/i.test(query);
      const sending = SENDING_CONTEXT.test(before) || /(?:^|[&?])(?:token|x-api-key)=/i.test(query);
      if (!(found.status === 'matched' || found.status === 'near_match' || ogc || sending)) {
        continue;
      }
      let placeholder = '<SERVICE_URL>';
      let tail = path.replace(BASE_URL_PREFIX, '/');
      if (found.status === 'matched' || found.status === 'near_match') {
        placeholder = base.hostPlaceholder(found.specId).value;
        const segments = path.split('/').filter((segment) => segment.length > 0);
        for (let start = segments.length - 1; start >= 0; start -= 1) {
          const candidate = matchSpec(`/${segments.slice(start).join('/')}`, base.index);
          if (
            (candidate.status === 'matched' || candidate.status === 'near_match') &&
            candidate.specId === found.specId &&
            candidate.template === found.template
          ) {
            tail = `/${segments.slice(start).join('/')}`;
            break;
          }
        }
      } else if (ogc) {
        const last = path
          .split('/')
          .filter((segment) => segment.length > 0)
          .pop();
        tail = last !== undefined ? `/${last}` : tail;
      }
      const replacement = `${placeholder}${tail}${query.length > 0 ? `?${query}` : ''}`;
      return {
        text: `${text.slice(0, match.index)}${replacement}${text.slice(match.index + url.length)}`,
        problem: docsHostProblem(host, placeholder),
      };
    }
    return undefined;
  };

  const finish = (result: CheckResult, extra: { problems: Problem[]; sources: SourceRef[] }): CheckResult => {
    const sources = dedupe([
      ...(result.sources ?? []),
      ...extra.sources,
      ...[...result.problems, ...extra.problems].flatMap((problem) => (problem.source !== undefined ? [problem.source] : [])),
    ]);
    return { ...result, problems: [...result.problems, ...extra.problems], ...(sources.length > 0 ? { sources } : {}) };
  };

  /** `verify`: re-run the rules on the suggestion before it is returned (the re-run itself does not build one). */
  const analyze = (original: string, verify: boolean): CheckResult => {
    let text = normalizeRequestText(original);
    const rewritten = rewriteDocsHostUrl(text);
    const preProblems: Problem[] = [];
    if (rewritten !== undefined) {
      text = rewritten.text;
      preProblems.push(rewritten.problem);
    }

    const parsed = parseRequest(text);
    const request = parsed.kind === 'request' ? parsed : undefined;
    let result: CheckResult =
      parsed.kind === 'unsupported'
        ? { status: 'unsupported', unsupported: parsed, problems: [], notes: [parsed.message] }
        : request === undefined
          ? { status: 'no_request', problems: [], notes: [] }
          : base.checkRequest(request);

    let checkedRequest = request;
    const ruleProblems: Problem[] = [...preProblems];
    const sources: SourceRef[] = [];
    let ogc: OgcFinding | undefined;

    if (request !== undefined) {
      const hostFinding = checkHost({
        request,
        knowledge,
        index: base.index,
        hostPlaceholder: base.hostPlaceholder,
        ...(options.docsHosts !== undefined ? { docsHosts: options.docsHosts } : {}),
      });
      ruleProblems.push(...hostFinding.problems);
      if (hostFinding.respecify !== undefined && result.status === 'no_spec_match') {
        // the path is an endpoint of a spec: check the request against it, as if it had gone to that spec's host
        checkedRequest = withHost(request, hostFinding.respecify.placeholder);
        result = base.checkRequest(checkedRequest);
      }
      if (result.status === 'no_spec_match' && request.shape !== 'json') {
        ogc = checkOgcRequest(request, table);
        if (ogc !== undefined) {
          const { match } = result;
          result = {
            status: 'ogc_checked',
            request,
            ...(match !== undefined ? { match } : {}),
            ...(ogc.operation !== undefined ? { operation: `${ogc.service.service} ${ogc.operation.name}` } : {}),
            problems: ogc.problems,
            notes: ogc.notes,
            ogc: {
              service: ogc.service.service,
              ...(ogc.requestName !== undefined ? { request: ogc.requestName } : {}),
              ...(ogc.version !== undefined ? { version: ogc.version } : {}),
              ...(ogc.operation !== undefined ? { operation: ogc.operation.name } : {}),
            },
          };
          sources.push(...ogc.sources);
        }
      }
    }

    /* authentication */
    const spec = result.spec !== undefined ? base.index.specs.find((candidate) => candidate.id === result.spec?.id) : undefined;
    const hostKey =
      request?.host !== undefined && isPlaceholderHost(request.host) && !isGenericPlaceholder(request.host)
        ? placeholderKey(request.host)
        : undefined;
    const hostIsDocumented =
      (hostKey !== undefined && knowledge.placeholders.has(hostKey)) ||
      (request?.host !== undefined && knowledge.realHosts.has(request.host.toLowerCase().replace(/:\d+$/, '')));
    const accepted = spec !== undefined ? acceptedCredentials(spec.doc) : [];
    const { analysis, problems: authProblems } = analyzeAuth({
      text: original,
      ...(checkedRequest !== undefined ? { request: checkedRequest } : {}),
      serviceRequest:
        result.status === 'checked' ||
        (result.status === 'ogc_checked' && !(request?.host !== undefined && thirdPartyHosts.has(hostNameOf(request.host)))) ||
        hostIsDocumented,
      accepted,
      ...(options.placeholderCredentials !== undefined ? { placeholderCredentials: options.placeholderCredentials } : {}),
      tokenPlaceholder,
      source: authSource,
    });
    ruleProblems.push(...authProblems);

    let outcome = finish({ ...result, auth: analysis }, { problems: ruleProblems, sources });
    if (outcome.status === 'checked' && result.suggestion !== undefined) {
      outcome = { ...outcome, suggestion: { ...result.suggestion, checked: true } };
    }

    /* the suggested request */
    // a reported 401/403 alone is about the token's permissions, not the text of the request
    if (
      checkedRequest !== undefined &&
      outcome.problems.some((problem) => problem.type !== 'auth_error_mentioned') &&
      outcome.suggestion === undefined
    ) {
      if (ogc !== undefined) {
        const hostHints = outcome.problems
          .filter((problem) => problem.type === 'wrong_host')
          .flatMap((problem) => problem.expected.split(' or '))
          .filter((candidate) => candidate.startsWith('<'));
        const built = suggestOgcRequest({
          request: checkedRequest,
          finding: ogc,
          table,
          knowledge,
          tokenPlaceholder,
          ...(hostHints.length > 0 ? { hostHints } : {}),
          ...(options.placeholderCredentials !== undefined ? { placeholderCredentials: options.placeholderCredentials } : {}),
        });
        const rest = withoutNoSuggestion(outcome);
        if (built.suggestion !== undefined && sameRequest(built.suggestion.text, checkedRequest)) {
          return {
            ...rest,
            noSuggestion: {
              reason: 'no_problems',
              explanation: 'The request already matches the documented example; what needs fixing is not in its text (see the problems).',
            },
          };
        }
        outcome =
          built.suggestion !== undefined
            ? {
                ...rest,
                suggestion: built.suggestion,
                sources: dedupe([...(outcome.sources ?? []), ...(built.suggestion.basedOn !== undefined ? [built.suggestion.basedOn] : [])]),
              }
            : { ...rest, noSuggestion: { reason: built.reason, explanation: built.explanation } };
      } else if (
        outcome.status === 'checked' &&
        result.match !== undefined &&
        (result.match.status === 'matched' || result.match.status === 'near_match') &&
        result.problems.length === 0 &&
        outcome.problems.some((problem) => REPAIRABLE.includes(problem.type))
      ) {
        // the spec check passes; the rules found a host or a token problem, which the same builder repairs
        const built = suggestRequest(checkedRequest, result.match, base.index, {
          hostPlaceholder: base.hostPlaceholder(result.match.specId),
          tokenPlaceholder,
          force: true,
        });
        const rest = withoutNoSuggestion(outcome);
        outcome =
          built.suggestion !== undefined
            ? { ...rest, suggestion: { ...built.suggestion, checked: true } }
            : { ...rest, noSuggestion: { reason: built.reason, explanation: built.explanation } };
      }
    }
    return verify ? verifySuggestion(outcome) : outcome;
  };

  /**
   * A suggestion is shown only when it passes the rules too, not just the spec check it was built under: the same text goes through
   * the whole check again. The token placeholder in it is the one thing that may remain (it stands for the real token); anything else
   * (a token in a place the API does not read, a wrong host) drops the suggestion, and the answer explains instead.
   */
  const verifySuggestion = (outcome: CheckResult): CheckResult => {
    const { suggestion } = outcome;
    if (suggestion === undefined) {
      return outcome;
    }
    const again = analyze(suggestion.text, false);
    const remaining = again.problems.filter((problem) => problem.type !== 'placeholder_credential');
    if (again.status === outcome.status && remaining.length === 0) {
      return outcome;
    }
    const rest = { ...outcome };
    delete rest.suggestion;
    return {
      ...rest,
      noSuggestion: {
        reason: 'failed_recheck',
        explanation: `A corrected request could not be built that passes the check${remaining.length > 0 ? ` (${remaining.map((problem) => problem.message).join(' ')})` : ''}.`,
      },
    };
  };

  const check = (original: string): CheckResult => analyze(original, true);

  return { base, check, hostPlaceholder: base.hostPlaceholder, ogcTable: table };
}

export { createRulesChecker };
export type { RulesChecker, RulesOptions };
