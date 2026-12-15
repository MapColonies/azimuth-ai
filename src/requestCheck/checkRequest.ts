import { matchBodySignature, matchSpec } from './matchSpec';
import { parseRequest } from './parseRequest';
import { collectDocsHostPlaceholders, createPlaceholderResolver, GENERIC_HOST_PLACEHOLDER, type HostPlaceholder } from './placeholders';
import { buildSpecIndex, type SpecIndex } from './specIndex';
import { suggestRequest } from './suggestRequest';
import { operationLabel, validateRequest } from './validate';
import type { CheckResult, MatchResult, ParsedRequest, Problem, RequestCheckOptions, SpecInput } from './types';

interface RequestChecker {
  /** The indexed specs, for callers that want to use `matchSpec`, `validateRequest` or `suggestRequest` directly. */
  index: SpecIndex;
  /** Parse, match, validate and suggest for one user message. */
  check: (text: string) => CheckResult;
  /** The same for an already parsed request. */
  checkRequest: (request: ParsedRequest) => CheckResult;
  /** The host placeholder used in suggestions for a spec. */
  hostPlaceholder: (specId: string) => HostPlaceholder;
}

function matchRequest(
  request: ParsedRequest,
  index: SpecIndex,
  hostBelongsElsewhere: (host: string | undefined, specId: string) => boolean
): MatchResult {
  if (request.shape === 'json') {
    return matchBodySignature(request.body?.json ?? request.body?.repairedJson, index);
  }
  const match = matchSpec(request.path, index);
  // paths are matched by their tail, so `/layers` on another service's host would pass for the replica server's `/layers`
  if ((match.status === 'matched' || match.status === 'near_match') && hostBelongsElsewhere(request.host, match.specId)) {
    return { status: 'none', reason: 'host_of_another_service' };
  }
  return match;
}

/**
 * Builds the request checker for a set of OpenAPI specs (the Corpus's `openapi[]`).
 *
 * The check runs only when exactly one spec matches the request (by path, or for a bare JSON body by its property names); with no match or several
 * matches nothing is checked and the result says so. A Suggested request is attached only when it passes the same check.
 */
function createRequestChecker(specs: SpecInput[], options: RequestCheckOptions = {}): RequestChecker {
  const index = buildSpecIndex(specs);
  const hostPlaceholder = createPlaceholderResolver(index, options.hostPlaceholders, options.corpus);

  const ownPlaceholders = new Map(index.specs.map((spec) => [spec.id, hostPlaceholder(spec.id).value]));
  const documentedPlaceholders = new Set(
    [...(options.corpus !== undefined ? collectDocsHostPlaceholders(options.corpus) : [])].filter((name) => !GENERIC_HOST_PLACEHOLDER.test(name))
  );
  /** A `<NAME_URL>` host that the docs (or this checker) tie to another service, or to no spec at all, is not the matched spec's host. */
  const hostBelongsElsewhere = (host: string | undefined, specId: string): boolean => {
    if (host === undefined || !/^<[^<>\s]+>$/.test(host) || host === ownPlaceholders.get(specId)) {
      return false;
    }
    return documentedPlaceholders.has(host) || [...ownPlaceholders.values()].includes(host);
  };

  const checkRequest = (request: ParsedRequest): CheckResult => {
    const match = matchRequest(request, index, hostBelongsElsewhere);
    const syntaxProblems: Problem[] = [];

    if (match.status !== 'matched' && match.status !== 'near_match') {
      if (request.shape === 'json' && request.body !== undefined && request.body.json === undefined) {
        syntaxProblems.push({
          type: 'invalid_json',
          location: 'body',
          name: '',
          expected: 'valid JSON',
          actual: request.body.jsonError ?? 'not JSON',
          message: `The request body is not valid JSON (${request.body.jsonError ?? 'not JSON'}).`,
        });
      }
      return {
        status: match.status === 'ambiguous' ? 'ambiguous' : 'no_spec_match',
        request,
        match,
        problems: syntaxProblems,
        notes: [],
        noSuggestion: {
          reason: 'not_checked',
          explanation: 'The request was not checked against an OpenAPI spec, so no corrected request is offered.',
        },
      };
    }

    const validation = validateRequest(request, match, index);
    const result: CheckResult = {
      status: 'checked',
      request,
      match,
      spec: { id: validation.spec.id, ...(validation.spec.title !== undefined ? { title: validation.spec.title } : {}), path: validation.spec.path },
      ...(validation.operation !== undefined ? { operation: operationLabel(validation.operation) } : {}),
      problems: validation.problems,
      notes: validation.notes,
    };
    if (validation.problems.length > 0) {
      const outcome = suggestRequest(request, match, index, {
        hostPlaceholder: hostPlaceholder(match.specId),
        ...(options.tokenPlaceholder !== undefined ? { tokenPlaceholder: options.tokenPlaceholder } : {}),
      });
      if (outcome.suggestion !== undefined) {
        result.suggestion = outcome.suggestion;
      } else {
        result.noSuggestion = { reason: outcome.reason, explanation: outcome.explanation };
      }
    }
    return result;
  };

  const check = (text: string): CheckResult => {
    const parsed = parseRequest(text);
    if (parsed.kind === 'unsupported') {
      return { status: 'unsupported', unsupported: parsed, problems: [], notes: [parsed.message] };
    }
    if (parsed.kind === 'none') {
      return { status: 'no_request', problems: [], notes: [] };
    }
    return checkRequest(parsed);
  };

  return { index, check, checkRequest, hostPlaceholder };
}

export { createRequestChecker };
export type { RequestChecker };
