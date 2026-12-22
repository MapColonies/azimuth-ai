import type { StoredChunk } from './indexes';

export type SourceKind = 'page' | 'openapi' | 'worked_example';

/** A citable source, as the chat contract sends it. `id` is 1-based and is what the answer cites as `[n]`. */
export interface Source {
  id: number;
  title: string;
  /** "Heading > Sub". */
  section?: string;
  /** Absolute: the configured portal URL + path + optional #anchor. */
  url: string;
  kind: SourceKind;
}

/** A source together with the retrieved passages behind it, in document order. Only `Source` fields ever leave the engine. */
export interface SourceWithPassages extends Source {
  passages: StoredChunk[];
}

/** The absolute portal URL of a path (without baseUrl) and an optional heading anchor. */
export function buildSourceUrl(portalUrl: string, path: string, anchor?: string): string {
  const base = portalUrl.replace(/\/+$/, '');
  return `${base}${path}${anchor !== undefined && anchor !== '' ? `#${encodeURIComponent(anchor)}` : ''}`;
}

/**
 * Groups ranked chunks into sources, one per (path, anchor) so every source id maps to exactly one URL. Sources keep the rank of
 * their best chunk; the passages of a source are put back in document order.
 */
export function groupIntoSources(rankedChunks: readonly StoredChunk[], portalUrl: string): SourceWithPassages[] {
  const groups = new Map<string, StoredChunk[]>();
  for (const chunk of rankedChunks) {
    const key = `${chunk.path}#${chunk.anchor ?? ''}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [chunk]);
    } else {
      group.push(chunk);
    }
  }

  return [...groups.values()].map((chunks, index) => {
    const first = chunks[0] as StoredChunk;
    const passages = [...chunks].sort((a, b) => a.ordinal - b.ordinal);
    const sections = [...new Set(passages.map((chunk) => chunk.section).filter((section) => section !== undefined))];
    return {
      id: index + 1,
      title: first.title,
      ...(sections.length > 0 ? { section: sections.join(', ') } : {}),
      url: buildSourceUrl(portalUrl, first.path, first.anchor),
      // a source with a reviewed Worked example among its passages is flagged as such, whichever chunk ranked first; its URL, title and
      // section are always those of the linked portal page, because that is where the example's chunks are stored (never the chat)
      kind: passages.some((chunk) => chunk.kind === 'worked_example') ? 'worked_example' : first.kind,
      passages,
    };
  });
}

/** Strips the passages: what the client sees. */
export function toPublicSource(source: SourceWithPassages): Source {
  return {
    id: source.id,
    title: source.title,
    ...(source.section !== undefined ? { section: source.section } : {}),
    url: source.url,
    kind: source.kind,
  };
}
