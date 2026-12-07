import { isPlaceholderHost, placeholderKey, placeholdersFor, type HostKnowledge } from './hostKnowledge';
import { checkOgcRequest, checkParamValue, type OgcFinding } from './ogcCheck';
import { CREDENTIAL_PARAM, isPlaceholder } from './ogcMine';
import { isPlaceholderCredential } from './auth';
import { parseRequest } from './parseRequest';
import { toUpperSnake } from './schemaUtils';
import type { OgcExample, OgcOperation, OgcParam, OgcServiceTable, OgcTable } from './ogcTypes';
import type { ParsedRequest, SuggestionOutcome } from './types';

/**
 * Suggested request for an OGC key-value service (MAPCO-12503). These services have no OpenAPI spec, so the suggestion is built ONLY from an example the
 * docs write for the same operation: the example's parameters, with the API Consumer's own layer, ids and filters substituted where that is safe, the
 * credential as `<TOKEN>` and the host as the placeholder the docs use for that endpoint. It must pass the same OGC check as any request and is flagged
 * `checked: false`: it was not checked against a spec, only against the parameters the docs list.
 */

const MAX_VALUE_LENGTH = 200;
/** How much an example weighs for each parameter of the API Consumer it has (by name), and for the exact spelling of it. */
const NAME_MATCH_WEIGHT = 4;
const SPELLING_MATCH_WEIGHT = 2;
const JWT_SHAPED = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
const GENERIC_PLACEHOLDER = '<SERVICE_URL>';
/** What an example takes from a third-party server (a public demo): the generic parameters stay, the values that belong to that server's data do not. */
const GENERIC_PARAMS = new Set(['service', 'request', 'version', 'format', 'style']);
const PROTOCOL_PAGES = '/docs/ogc/protocols/';

function lower(text: string): string {
  return text.toLowerCase();
}

function matches(param: OgcParam, name: string): boolean {
  return [param.name, ...(param.aliases ?? [])].some((candidate) => lower(candidate) === lower(name));
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function encodeValue(value: string): string {
  return isPlaceholder(value) ? value : encodeURIComponent(value).replace(/%3A/gi, ':').replace(/%2F/gi, '/').replace(/%2C/gi, ',');
}

/** Values of the API Consumer that are fit to be echoed: no removed credential, no URL of theirs, no token. */
function isSafeValue(value: string, forbidden: string[]): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_VALUE_LENGTH &&
    !/<REDACTED>/i.test(trimmed) &&
    !/:\/\//.test(trimmed) &&
    !JWT_SHAPED.test(trimmed) &&
    !/^bearer\s/i.test(trimmed) &&
    !forbidden.some((text) => text.length > 0 && lower(trimmed).includes(lower(text)))
  );
}

/** A parameter the table gives no type (`TileRow`) is still a whole number when the documented example writes one: `TileMatrix=abc` is not kept. */
function fitsExample(documented: string, value: string): boolean {
  return !/^\d+$/.test(documented.trim()) || /^\d+$/.test(value.trim());
}

/** The example is written for a MapColonies endpoint: its host is a placeholder of the docs, not a server of another project. */
function isOwnExample(example: OgcExample): boolean {
  return example.host !== undefined && isPlaceholderHost(example.host);
}

/** The value an example gives a parameter, or a placeholder for it when the example comes from a third-party server and the value is that server's data (`TileMatrix=17`). */
function exampleValue(example: OgcExample, name: string, value: string): string {
  return isOwnExample(example) || GENERIC_PARAMS.has(lower(name)) || isPlaceholder(value) ? value : `<${toUpperSnake(name) || 'VALUE'}>`;
}

/** An example is a base for a suggestion when none of its values is markup or text that is not a value (the FILTER of a response link). */
const BRACKET_LENGTH = 1;

function isUsableExample(example: OgcExample): boolean {
  return example.params.every(({ value }) => isPlaceholder(value) || !/[<>\s]/.test(value));
}

/**
 * Documented placeholders to try as the host, best first: the API Consumer's own when the docs use it for this endpoint, the placeholder of the protocol page
 * (`<WFS_SERVICE_URL>`, which stands for any WFS service), the only one the docs use for the endpoint, else the generic `<SERVICE_URL>` of the authentication page.
 * Placeholders in `<...>` only: the parser does not read `[...]` hosts.
 */
function hostCandidates(
  path: string,
  service: OgcServiceTable,
  userHost: string | undefined,
  knowledge: HostKnowledge,
  hints: string[] = []
): string[] {
  const endpoint = lower(
    path
      .split('/')
      .filter((segment) => segment.length > 0)
      .pop() ?? ''
  );
  const serving = placeholdersFor(knowledge, endpoint)
    .map((candidate) => candidate.display)
    .filter((display) => display.startsWith('<'));
  const userKey = userHost !== undefined && isPlaceholderHost(userHost) ? placeholderKey(userHost) : undefined;
  const own = serving.filter((display) => placeholderKey(display) === userKey);
  const protocol = service.examples
    .filter((candidate) => candidate.page.startsWith(PROTOCOL_PAGES) && candidate.host?.startsWith('<') === true)
    .map((candidate) => candidate.host ?? '');
  return [...new Set([...own, ...protocol, ...hints, ...(serving.length === 1 ? serving : []), GENERIC_PLACEHOLDER])];
}

/** The path of the endpoint: the API Consumer's when it names the service or is one the docs use, else the one the docs use for the service's placeholder hosts. No deployment prefix. */
function endpointPath(request: ParsedRequest, example: OgcExample, service: OgcServiceTable): string {
  const last = (path: string | undefined): string =>
    lower(
      (path ?? '')
        .split('/')
        .filter((segment) => segment.length > 0)
        .pop() ?? ''
    );
  const documented = service.examples
    .filter((candidate) => candidate.host !== undefined && isPlaceholderHost(candidate.host))
    .map((candidate) => last(candidate.path));
  const mine = last(request.path);
  if (mine.length > 0 && (mine === lower(service.service) || documented.includes(mine))) {
    return `/${mine}`;
  }
  return example.host !== undefined && isPlaceholderHost(example.host) ? example.path : `/${documented[0] ?? lower(service.service)}`;
}

interface OgcSuggestInput {
  request: ParsedRequest;
  finding: OgcFinding;
  table: OgcTable;
  knowledge: HostKnowledge;
  tokenPlaceholder: string;
  placeholderCredentials?: string[];
  /** The hosts a wrong_host problem named as the right ones, the most used first: the suggestion uses them before any other. */
  hostHints?: string[];
}

function suggestOgcRequest(input: OgcSuggestInput): SuggestionOutcome {
  const { request, finding, knowledge, tokenPlaceholder, placeholderCredentials } = input;
  const { service } = finding;
  const requested = request.query.find((param) => lower(param.name) === 'request');
  const didYouMean = finding.problems.find((problem) => problem.name.toLowerCase() === 'request' && problem.didYouMean !== undefined)?.didYouMean;
  const operation: OgcOperation | undefined =
    finding.operation?.supported === true && finding.operation.kvp
      ? finding.operation
      : service.operations.find(
          (candidate) => didYouMean !== undefined && candidate.supported && candidate.kvp && lower(candidate.name) === lower(didYouMean)
        );
  if (operation === undefined) {
    return {
      reason: 'cannot_repair',
      explanation: `The ${service.service} operation${requested !== undefined ? ` \`${requested.value}\`` : ''} is not one the docs show a request for, so no corrected request is offered.`,
    };
  }

  const defs = [...service.common, ...operation.params];
  const query = request.query.filter((param) => !CREDENTIAL_PARAM.test(param.name));
  const userDef = (name: string): OgcParam | undefined => defs.find((def) => matches(def, name));
  const userNames = query.map((param) => userDef(param.name)?.name).filter((name): name is string => name !== undefined);
  const examples = service.examples.filter((example) => lower(example.request) === lower(operation.name) && isUsableExample(example));
  if (examples.length === 0) {
    return {
      reason: 'no_example',
      explanation: `The docs have no ${service.service} ${operation.name} example to build a corrected request from, so none is offered.`,
    };
  }
  const score = (example: OgcExample): number =>
    example.params.filter((param) => userNames.some((name) => lower(name) === lower(userDef(param.name)?.name ?? param.name))).length *
      NAME_MATCH_WEIGHT +
    example.params.filter((param) => query.some((mine) => mine.name === param.name)).length * SPELLING_MATCH_WEIGHT +
    // an example written for a MapColonies endpoint (a placeholder host) is preferred to one taken from a third-party server
    (isOwnExample(example) ? NAME_MATCH_WEIGHT : 0) -
    // parameters the example has and the API Consumer did not ask for come along with it: the fewer, the closer to the request
    example.params.filter(
      (param) =>
        !['service', 'request', 'version'].includes(lower(param.name)) &&
        !userNames.some((name) => lower(name) === lower(userDef(param.name)?.name ?? param.name))
    ).length;
  const [example] = [...examples].sort((a, b) => score(b) - score(a));
  if (example === undefined) {
    return { reason: 'no_example', explanation: 'No documented example fits.' };
  }

  const forbidden = [
    ...(request.host !== undefined && !isPlaceholderHost(request.host) ? [request.host.replace(/:\d+$/, '')] : []),
    ...[...request.query, ...request.headers]
      .filter((entry) => CREDENTIAL_PARAM.test(entry.name) || /^authorization$/i.test(entry.name))
      .map((entry) => entry.value.replace(/^bearer\s+/i, ''))
      .filter((value) => !isPlaceholderCredential(value, placeholderCredentials))
      // a credential left in brackets (`<Q9w8...>`) is also forbidden without them
      .flatMap((value) => [value, ...(/^[<[{].+[>\]}]$/.test(value) ? [value.slice(BRACKET_LENGTH, -BRACKET_LENGTH)] : [])])
      .filter((value) => !isPlaceholder(value)),
  ];
  const changes: string[] = [`built from the documented ${service.service} ${operation.name} example on ${example.page}`];
  const used = new Set<string>();
  const leftOut: string[] = [];
  const pairs: string[] = [];
  const push = (name: string, value: string): void => {
    pairs.push(`${name}=${encodeValue(value)}`);
  };
  const valueProblem = (def: OgcParam, name: string, value: string): boolean =>
    checkParamValue(service, def, name, value, `${service.service} ${operation.name}`) !== undefined;

  for (const param of example.params) {
    const def = userDef(param.name);
    const mine = query.find((candidate) => (def !== undefined ? matches(def, candidate.name) : lower(candidate.name) === lower(param.name)));
    const key = lower(def?.name ?? param.name);
    used.add(key);
    if (mine === undefined) {
      // what the example has and the request did not ask for is left out, unless the operation needs it
      if (defs.some((candidate) => candidate.required && matches(candidate, param.name))) {
        push(param.name, exampleValue(example, param.name, param.value));
      } else {
        leftOut.push(param.name);
      }
      continue;
    }
    if (['service', 'request'].includes(key)) {
      push(param.name, param.value);
      continue;
    }
    if (
      def !== undefined &&
      isSafeValue(mine.value, forbidden) &&
      !valueProblem(def, param.name, mine.value) &&
      fitsExample(param.value, mine.value)
    ) {
      push(param.name, mine.value);
      if (lower(mine.value) !== lower(param.value)) {
        changes.push(`kept your value for \`${param.name}\``);
      }
    } else {
      const replacement = exampleValue(example, param.name, param.value);
      push(param.name, replacement);
      changes.push(`replaced your value of \`${mine.name}\` with ${replacement === param.value ? 'the documented one' : replacement}`);
    }
  }
  for (const param of query) {
    const def = userDef(param.name);
    if (def === undefined) {
      changes.push(`removed \`${param.name}\`, which the docs do not list for ${service.service} ${operation.name}`);
      continue;
    }
    const key = lower(def.name);
    if (used.has(key) || ['service', 'request', 'version'].includes(key)) {
      continue;
    }
    used.add(key);
    if (isSafeValue(param.value, forbidden) && !valueProblem(def, def.name, param.value)) {
      push(def.name, param.value);
      changes.push(`kept \`${def.name}\``);
    } else {
      changes.push(`removed \`${param.name}\` (its value is not one the docs allow)`);
    }
  }
  if (leftOut.length > 0) {
    changes.push(`left out ${leftOut.map((name) => `\`${name}\``).join(', ')} of the example, which you did not use and the docs do not require`);
  }
  pairs.push(`token=${tokenPlaceholder}`);
  changes.push(`credentials are sent as \`token=${tokenPlaceholder}\``);

  const path = endpointPath(request, example, service);
  const failure = {
    reason: 'failed_recheck' as const,
    explanation: `A corrected ${service.service} ${operation.name} request could not be built from the documented example that passes the check.`,
  };
  /* the suggestion goes through the same check as any request, and never carries the API Consumer's host or credentials */
  let host: string | undefined;
  let text = '';
  for (const candidate of hostCandidates(path, service, request.host, knowledge, input.hostHints)) {
    const url = `${candidate}${path}?${pairs.join('&')}`;
    const rendered = request.shape === 'curl' ? `curl --location ${shellQuote(url)}` : url;
    const parsed = parseRequest(rendered);
    const rechecked = parsed.kind === 'request' ? checkOgcRequest(parsed, input.table) : undefined;
    const leaked = forbidden.some((secret) => secret.length > 0 && lower(rendered).includes(lower(secret))) || /<REDACTED>/i.test(rendered);
    if (
      rechecked?.problems.length === 0 &&
      rechecked.service.service === service.service &&
      rechecked.operation?.name === operation.name &&
      !leaked
    ) {
      host = candidate;
      text = rendered;
      break;
    }
  }
  if (host === undefined) {
    return failure;
  }
  if (request.host !== host) {
    changes.push(`host is the documented ${host}`);
  }
  return {
    suggestion: {
      shape: request.shape === 'curl' ? 'curl' : 'url',
      text,
      hostPlaceholder: { value: host, source: 'docs' },
      changes,
      checked: false,
      basedOn: { path: example.page, ...(example.anchor !== undefined ? { anchor: example.anchor } : {}), role: 'documented_example' },
    },
  };
}

export { suggestOgcRequest };
