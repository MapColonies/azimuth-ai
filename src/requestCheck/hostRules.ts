import {
  DEPLOYMENT_PREFIX,
  endpointOf,
  hostServes,
  isGenericPlaceholder,
  isPlaceholderHost,
  placeholderKey,
  placeholdersFor,
  type HostKnowledge,
} from './hostKnowledge';
import { matchSpec } from './matchSpec';
import type { HostPlaceholder } from './placeholders';
import type { SpecIndex } from './specIndex';
import type { ParsedRequest, Problem } from './types';

/**
 * Wrong-host rules (MAPCO-12503): the path belongs to one service and the host to another, the docs site is used as an API host, the scheme differs from
 * the one the docs show, or the deployment prefix the docs show is missing. All knowledge comes from the Corpus (`hostKnowledge.ts`).
 */

/** Hosts that serve the docs themselves: pages, never the API. */
const DEFAULT_DOCS_HOSTS = ['.github.io'];
const LOCAL_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?$/i;

function hostName(host: string): string {
  return host.replace(/:\d+$/, '').toLowerCase();
}

function isDocsHost(host: string | undefined, docsHosts: string[] = DEFAULT_DOCS_HOSTS): boolean {
  if (host === undefined) {
    return false;
  }
  const name = hostName(host);
  return [...DEFAULT_DOCS_HOSTS, ...docsHosts].some((entry) => {
    const lowered = entry.toLowerCase();
    return lowered.startsWith('.') ? name.endsWith(lowered) || name === lowered.slice(1) : name === lowered || name.endsWith(`.${lowered}`);
  });
}

function docsHostProblem(host: string, expected = '<SERVICE_URL>'): Problem {
  return {
    type: 'docs_host_as_api',
    location: 'host',
    name: host,
    expected: `the host of the service itself, written in the docs as ${expected}`,
    actual: host,
    message: `\`${host}\` serves the documentation pages, not the API. Send API requests to the host of the service itself (the docs write it as ${expected}).`,
  };
}

function listOf(items: string[]): string {
  const [last = '', ...before] = [...items].reverse();
  return before.length === 0 ? last : `${before.reverse().join(', ')} or ${last}`;
}

interface HostRuleInput {
  request: ParsedRequest;
  knowledge: HostKnowledge;
  index: SpecIndex;
  hostPlaceholder: (specId: string) => HostPlaceholder;
  docsHosts?: string[];
}

interface HostFinding {
  problems: Problem[];
  /** The path is an endpoint of this spec but the host was another service's: the request should be checked against the spec with its host. */
  respecify?: { specId: string; placeholder: string };
}

const MAX_ENDPOINTS_SHOWN = 3;

function describeHost(endpoints: Iterable<string>): string {
  return [...endpoints]
    .slice(0, MAX_ENDPOINTS_SHOWN)
    .map((endpoint) => `\`/${endpoint}\``)
    .join(', ');
}

function checkHost(input: HostRuleInput): HostFinding {
  const { request, knowledge, index } = input;
  const problems: Problem[] = [];
  const host = request.host;
  if (host === undefined || request.path === undefined) {
    return { problems };
  }
  const endpoint = endpointOf(request.path);
  let respecify: HostFinding['respecify'];

  /* the docs site is not an API */
  if (isDocsHost(host, input.docsHosts)) {
    return { problems: [docsHostProblem(host)] };
  }

  /* the path belongs to a service whose host the docs write differently */
  const hostIsPlaceholder = isPlaceholderHost(host);
  const hostKey = hostIsPlaceholder ? placeholderKey(host) : undefined;
  const known = hostKey !== undefined && !isGenericPlaceholder(host) ? knowledge.placeholders.get(hostKey) : undefined;
  const realHost = !hostIsPlaceholder ? knowledge.realHosts.get(hostName(host)) : undefined;
  const match = matchSpec(request.path, index);
  if ((match.status === 'matched' || match.status === 'near_match') && known !== undefined) {
    const expected = input.hostPlaceholder(match.specId).value;
    if (placeholderKey(expected) !== known.key) {
      const spec = index.specs.find((candidate) => candidate.id === match.specId);
      problems.push({
        type: 'wrong_host',
        location: 'host',
        name: host,
        expected,
        actual: host,
        message: `The path \`${request.path}\` belongs to the ${spec?.title ?? match.specId} API, which the docs write with the host ${expected}, but the request goes to ${host}${known.endpoints.size > 0 ? `, which the docs use for ${describeHost(known.endpoints.keys())}` : ''}. Use ${expected} as the host.`,
        ...(spec !== undefined ? { source: { path: spec.path, role: 'host' as const } } : {}),
      });
      respecify = { specId: match.specId, placeholder: expected };
    }
  } else if (endpoint !== undefined && (known !== undefined || realHost !== undefined)) {
    const serves = known !== undefined ? hostServes(known, endpoint) : realHost?.endpoints.has(endpoint) === true;
    const knownEndpoints = known !== undefined ? [...known.endpoints.keys(), ...known.specEndpoints] : [...(realHost?.endpoints ?? [])];
    const page = knowledge.endpointPages.get(endpoint);
    const others = placeholdersFor(knowledge, endpoint).filter((candidate) => candidate.key !== known?.key);
    if (!serves && knownEndpoints.length > 0 && others.length > 0) {
      const expected = others.slice(0, MAX_ENDPOINTS_SHOWN).map((candidate) => candidate.display);
      problems.push({
        type: 'wrong_host',
        location: 'host',
        name: host,
        expected: expected.join(' or '),
        actual: host,
        message: `The docs serve \`/${endpoint}\` from ${listOf(expected)}, not from ${host}, which they use for ${describeHost(knownEndpoints)}. Use ${listOf(expected)} as the host.`,
        ...(page !== undefined ? { source: { ...page, role: 'host' as const } } : {}),
      });
    }
  }

  /* the scheme the docs show for this host */
  const scheme = /^(https?):/i.exec(request.url ?? '')?.[1]?.toLowerCase();
  if (realHost !== undefined && scheme !== undefined && !realHost.schemes.has(scheme)) {
    const documented = [...realHost.schemes].join(' or ');
    problems.push({
      type: 'insecure_scheme',
      location: 'url',
      name: 'scheme',
      expected: documented,
      actual: scheme,
      message: `The docs show ${realHost.host} over ${documented}, but the request uses ${scheme}.`,
    });
  }

  /* the deployment prefix the docs show for this endpoint */
  const prefix = endpoint !== undefined ? knowledge.prefixes.get(endpoint) : undefined;
  if (realHost !== undefined && !LOCAL_HOST.test(host) && prefix !== undefined && endpoint !== undefined && !DEPLOYMENT_PREFIX.test(request.path)) {
    const placeholder = placeholdersFor(knowledge, endpoint)[0]?.display;
    problems.push({
      type: 'missing_prefix',
      location: 'path',
      name: request.path,
      expected: `${prefix}/${endpoint}`,
      actual: request.path,
      message: `The docs show \`/${endpoint}\` under the deployment prefix \`${prefix}\` (\`${prefix}/${endpoint}\`), but the request path \`${request.path}\` has no prefix.${placeholder !== undefined ? ` In the docs the request is written ${placeholder}/${endpoint}.` : ''}`,
    });
  }

  return { problems, ...(respecify !== undefined ? { respecify } : {}) };
}

export { checkHost, isDocsHost, docsHostProblem, DEFAULT_DOCS_HOSTS };
export type { HostRuleInput, HostFinding };
