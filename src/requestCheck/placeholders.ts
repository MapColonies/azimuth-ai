import { matchSpec } from './matchSpec';
import { toUpperSnake } from './schemaUtils';
import type { SpecIndex } from './specIndex';
import type { CorpusLike } from './types';

type PlaceholderSource = 'config' | 'docs' | 'derived';

interface HostPlaceholder {
  /** Including the angle brackets: `<GEOCODING_URL>`. */
  value: string;
  source: PlaceholderSource;
}

/** How many leading route segments (`/docs/MapColonies/vector`) identify an area of the docs. */
const DOCS_AREA_SEGMENTS = 3;

/** Docs placeholders for a service host look like `<GEOCODING_URL>`, `<ELEVATION_SERVICE_URL>`, `<RASTER-CATALOG-SERVICE_URL>`. */
const DOCS_HOST_PLACEHOLDER = /<([A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)*[_-]URL)>(\/[^\s'"`?<>)]*)/g;

/** The authentication page teaches `<SERVICE_URL>` for any service, so it says nothing about which one is meant. */
const GENERIC_HOST_PLACEHOLDER = /^<(?:SERVICE|HOST|BASE|API|SERVER|ENDPOINT|URL)(?:[_-](?:URL|HOST|ENDPOINT))?>$/i;

function wrap(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed : `<${trimmed}>`;
}

/** The first three route segments (`/docs/MapColonies/vector`), lower-cased: the area of the docs a spec belongs to. */
function docsArea(path: string): string {
  return path
    .split('/')
    .filter((segment) => segment.length > 0)
    .slice(0, DOCS_AREA_SEGMENTS)
    .join('/')
    .toLowerCase();
}

/**
 * Learns each spec's host placeholder from the docs.
 *
 * Every `<NAME_URL>/path` in a Corpus code block or inline code (the convention of "apply the site placeholder and token conventions", developer-portal 9d1fa5f99)
 * votes for the spec whose path template it matches, provided the page sits in the same docs area as the spec's API page
 * (so a `/layers` request in the raster docs does not vote for the vector replica server). The most frequent name wins.
 */
function deriveDocsPlaceholders(index: SpecIndex, corpus: CorpusLike): Map<string, string> {
  const votes = new Map<string, Map<string, number>>();
  for (const page of corpus.pages) {
    const area = docsArea(page.path);
    for (const section of page.sections) {
      for (const block of section.blocks) {
        const text = block.type === 'code' ? (block as { code: string }).code : block.type === 'text' ? (block as { text: string }).text : '';
        for (const match of text.matchAll(DOCS_HOST_PLACEHOLDER)) {
          const name = match[1];
          const found = matchSpec(match[2], index);
          if (name === undefined || found.status !== 'matched') {
            continue;
          }
          const spec = index.specs.find((candidate) => candidate.id === found.specId);
          if (spec === undefined || docsArea(spec.path) !== area) {
            continue;
          }
          const counts = votes.get(spec.id) ?? new Map<string, number>();
          counts.set(`<${name}>`, (counts.get(`<${name}>`) ?? 0) + 1);
          votes.set(spec.id, counts);
        }
      }
    }
  }
  const result = new Map<string, string>();
  for (const [specId, counts] of votes) {
    const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (best !== undefined) {
      result.set(specId, best[0]);
    }
  }
  return result;
}

/** Every `<NAME_URL>` host placeholder the docs use, whichever service it stands for. */
function collectDocsHostPlaceholders(corpus: CorpusLike): Set<string> {
  const names = new Set<string>();
  for (const page of corpus.pages) {
    for (const section of page.sections) {
      for (const block of section.blocks) {
        const text = block.type === 'code' ? (block as { code: string }).code : block.type === 'text' ? (block as { text: string }).text : '';
        for (const match of text.matchAll(DOCS_HOST_PLACEHOLDER)) {
          names.add(`<${match[1]}>`);
        }
      }
    }
  }
  return names;
}

/** Name used when neither config nor docs say: `exporter-management-openapi` becomes `<EXPORTER_MANAGEMENT_URL>`. */
function derivedPlaceholder(specId: string): string {
  return `<${toUpperSnake(specId.replace(/[-_]?openapi$/i, ''))}_URL>`;
}

function createPlaceholderResolver(
  index: SpecIndex,
  overrides: Record<string, string> = {},
  corpus?: CorpusLike
): (specId: string) => HostPlaceholder {
  const fromDocs = corpus !== undefined ? deriveDocsPlaceholders(index, corpus) : new Map<string, string>();
  return (specId) => {
    const configured = overrides[specId];
    if (configured !== undefined) {
      return { value: wrap(configured), source: 'config' };
    }
    const documented = fromDocs.get(specId);
    if (documented !== undefined) {
      return { value: documented, source: 'docs' };
    }
    return { value: derivedPlaceholder(specId), source: 'derived' };
  };
}

export { GENERIC_HOST_PLACEHOLDER, collectDocsHostPlaceholders, createPlaceholderResolver, deriveDocsPlaceholders, derivedPlaceholder };
export type { HostPlaceholder, PlaceholderSource };
