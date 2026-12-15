/**
 * Corpus contract v1: the shape of `azimuth-corpus.json`, published by the developer portal build.
 *
 * The engine's own copy of `plugins/azimuth-corpus/types.ts` of the developer-portal repository (which is authoritative).
 * Two amendments of the original contract are tolerated: `headingPath` may start with the page's visible H1 when it differs from the
 * title, and a section may have no blocks (a heading followed directly by another heading, or only a diagram).
 */
export const SUPPORTED_SCHEMA_VERSION = 1;

export interface AzimuthCorpus {
  schemaVersion: 1;
  /** Hex sha256 of the canonical JSON of `{ pages, openapi }`; changes if and only if the content changes. */
  version: string;
  /** ISO-8601 build time, informational only. */
  generatedAt: string;
  pages: CorpusPage[];
  openapi: CorpusOpenApiSpec[];
}

export interface CorpusPage {
  /** Route without baseUrl, leading slash, no trailing slash, e.g. `/docs/MapColonies/DEM/Services/elevation`. */
  path: string;
  title: string;
  description?: string;
  sections: CorpusSection[];
}

export interface CorpusSection {
  /** Heading texts leading to this section, outermost first. May be empty (text before the first heading). */
  headingPath: string[];
  /** Id of the section's heading, for deep links. */
  anchor?: string;
  /** May be empty. */
  blocks: CorpusBlock[];
}

export type CorpusBlock = CorpusTextBlock | CorpusCodeBlock;

export interface CorpusTextBlock {
  type: 'text';
  /** Markdown. */
  text: string;
  /** Labels of the enclosing tab panels, outermost first. */
  tabs?: string[];
}

export interface CorpusCodeBlock {
  type: 'code';
  language: string | null;
  /** Original line breaks, unescaped. */
  code: string;
  title?: string;
  tabs?: string[];
}

export interface CorpusOpenApiSpec {
  /** Stable id from the file name, e.g. `elevation-openapi`. */
  id: string;
  /** `info.title` of the spec. */
  title: string;
  /** The API reference page route without baseUrl, e.g. `/docs/MapColonies/dem/services/elevation/api`. */
  path: string;
  /** Static path of the spec file without baseUrl. */
  specFile: string;
  /** The full parsed OpenAPI document. */
  spec: Record<string, unknown>;
}
