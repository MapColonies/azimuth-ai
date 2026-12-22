import { GENERIC_HOST_PLACEHOLDER } from './placeholders';
import type { SpecIndex } from './specIndex';
import type { CorpusLike } from './types';

/**
 * What the docs say about hosts: which service endpoints each documented host placeholder (`<LAYER_PARTS_QUERY_SERVICE_URL>`) serves,
 * which real hosts the docs show and over which scheme, and under which deployment prefix (`/api/raster/v1`) the docs show an endpoint.
 * Everything is read from the Corpus; nothing here is a hand-written list of hosts.
 */

interface DocsPlaceholder {
  /** Upper-case name without brackets or hyphens: `LAYER_PARTS_QUERY_SERVICE_URL`. */
  key: string;
  /** In angle brackets as the docs write it first: `<LAYER_PARTS_QUERY_SERVICE_URL>` (`[NAME_URL]` too is read as `<NAME_URL>`). */
  display: string;
  /** First path segment (lower case) of every `<NAME_URL>/segment`, with how often the docs write it. */
  endpoints: Map<string, number>;
  /** First segments of the paths of the OpenAPI spec this placeholder stands for (added by `addSpecEndpoints`). */
  specEndpoints: Set<string>;
}

interface DocsRealHost {
  host: string;
  schemes: Set<string>;
  endpoints: Set<string>;
}

interface HostKnowledge {
  placeholders: Map<string, DocsPlaceholder>;
  realHosts: Map<string, DocsRealHost>;
  /** Endpoint (lower case) to the deployment prefix the docs show it under: `wfs` to `/api/raster/v1`. */
  prefixes: Map<string, string>;
  /** Endpoint (lower case) to the first docs page and section that write a request to it: the page to cite for the host of the endpoint. */
  endpointPages: Map<string, { path: string; anchor?: string }>;
}

/** `<NAME_URL>/path` or `[NAME_URL]/path` as the docs write the host of a service. */
const DOCS_HOST = /([<[])([A-Za-z0-9][A-Za-z0-9_-]*(?:URL|HOST)[A-Za-z0-9_-]*)[>\]](\/[^\s'"`?<>)\]]*)?/g;
/** A deployed service URL: an http(s) host, then a path such as `/api/raster/v1/wfs`. */
const DEPLOYED_URL = /(https?):\/\/([\w.-]+)(?::\d+)?(\/api\/[\w-]+\/v\d+)\/([\w.-]+)/g;
const DEPLOYMENT_PREFIX = /^\/api\/[\w-]+\/v\d+(?=\/|$)/i;

const PLACEHOLDER_HOST = /^[<[][^<>[\]\s]+[>\]]$/;

function isPlaceholderHost(host: string): boolean {
  return PLACEHOLDER_HOST.test(host);
}

function placeholderKey(host: string): string {
  return host
    .replace(/^[<[]|[>\]]$/g, '')
    .replace(/-/g, '_')
    .toUpperCase();
}

function isGenericPlaceholder(host: string): boolean {
  return GENERIC_HOST_PLACEHOLDER.test(`<${placeholderKey(host)}>`);
}

/** The endpoint a path asks for: its first segment once a deployment prefix is removed, lower case. */
function endpointOf(path: string | undefined): string | undefined {
  const rest = (path ?? '').replace(DEPLOYMENT_PREFIX, '');
  return rest
    .split('/')
    .find((segment) => segment.length > 0)
    ?.toLowerCase();
}

function buildHostKnowledge(corpus: CorpusLike | undefined): HostKnowledge {
  const knowledge: HostKnowledge = { placeholders: new Map(), realHosts: new Map(), prefixes: new Map(), endpointPages: new Map() };
  const prefixVotes = new Map<string, Map<string, number>>();
  for (const page of corpus?.pages ?? []) {
    for (const section of page.sections) {
      for (const block of section.blocks) {
        const text = block.type === 'code' && 'code' in block ? block.code : block.type === 'text' && 'text' in block ? block.text : '';
        for (const match of text.matchAll(DOCS_HOST)) {
          const name = match[2] ?? '';
          const display = `<${name}>`; // the docs also write `[NAME_URL]`; the library reads and writes angle brackets
          if (isGenericPlaceholder(display)) {
            continue;
          }
          const key = placeholderKey(display);
          const known = knowledge.placeholders.get(key) ?? { key, display, endpoints: new Map<string, number>(), specEndpoints: new Set<string>() };
          const endpoint = endpointOf(match[3]);
          if (endpoint !== undefined) {
            if (!knowledge.endpointPages.has(endpoint)) {
              knowledge.endpointPages.set(endpoint, { path: page.path, ...(section.anchor !== undefined ? { anchor: section.anchor } : {}) });
            }
            known.endpoints.set(endpoint, (known.endpoints.get(endpoint) ?? 0) + 1);
          }
          knowledge.placeholders.set(key, known);
        }
        for (const match of text.matchAll(DEPLOYED_URL)) {
          const [, scheme = '', host = '', prefix = '', endpointText = ''] = match;
          const endpoint = endpointText.toLowerCase();
          const real = knowledge.realHosts.get(host.toLowerCase()) ?? {
            host: host.toLowerCase(),
            schemes: new Set<string>(),
            endpoints: new Set<string>(),
          };
          real.schemes.add(scheme.toLowerCase());
          real.endpoints.add(endpoint);
          knowledge.realHosts.set(real.host, real);
          const votes = prefixVotes.get(endpoint) ?? new Map<string, number>();
          votes.set(prefix.toLowerCase(), (votes.get(prefix.toLowerCase()) ?? 0) + 1);
          prefixVotes.set(endpoint, votes);
        }
      }
    }
  }
  for (const [endpoint, votes] of prefixVotes) {
    const [best] = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (best !== undefined) {
      knowledge.prefixes.set(endpoint, best[0]);
    }
  }
  return knowledge;
}

/** Adds the endpoints of the OpenAPI specs to the placeholder each spec is written with, so a host is known for every path of its spec. */
function addSpecEndpoints(knowledge: HostKnowledge, index: SpecIndex, hostPlaceholder: (specId: string) => { value: string }): void {
  for (const spec of index.specs) {
    const display = hostPlaceholder(spec.id).value;
    const key = placeholderKey(display);
    const known = knowledge.placeholders.get(key) ?? { key, display, endpoints: new Map<string, number>(), specEndpoints: new Set<string>() };
    for (const entry of spec.entries) {
      const endpoint = endpointOf(entry.template);
      if (endpoint !== undefined && !endpoint.startsWith('{')) {
        known.specEndpoints.add(endpoint);
      }
    }
    knowledge.placeholders.set(key, known);
  }
}

/** Whether the docs (or the spec the placeholder stands for) have this host serve the endpoint. */
function hostServes(placeholder: DocsPlaceholder, endpoint: string): boolean {
  return placeholder.endpoints.has(endpoint) || placeholder.specEndpoints.has(endpoint);
}

/** Placeholders the docs write in front of an endpoint, most often written first. Only what the docs show, not what the specs imply. */
function placeholdersFor(knowledge: HostKnowledge, endpoint: string): DocsPlaceholder[] {
  return [...knowledge.placeholders.values()]
    .filter((placeholder) => placeholder.endpoints.has(endpoint))
    .sort((a, b) => (b.endpoints.get(endpoint) ?? 0) - (a.endpoints.get(endpoint) ?? 0) || a.key.localeCompare(b.key));
}

export {
  buildHostKnowledge,
  addSpecEndpoints,
  placeholdersFor,
  hostServes,
  endpointOf,
  isPlaceholderHost,
  isGenericPlaceholder,
  placeholderKey,
  DEPLOYMENT_PREFIX,
};
export type { HostKnowledge, DocsPlaceholder, DocsRealHost };
