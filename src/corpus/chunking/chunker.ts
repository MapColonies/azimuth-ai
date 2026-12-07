import type { AzimuthCorpus, CorpusBlock, CorpusPage, CorpusSection } from '../types';
import { chunkOpenApiSpec } from './openapiChunker';
import { splitToFit, tailWithin, type TokenCounter } from './textSplitter';

/**
 * Bump when the chunk text format or the chunking rules change: a stored corpus chunked by another version is re-ingested even when
 * the corpus version and the embedding model are unchanged.
 */
const CHUNKER_VERSION = 1;

/** `worked_example` chunks are not made from the Corpus: they hold a reviewed Worked example (MAPCO-12500) and are cited at the page it links to. */
type ChunkKind = 'page' | 'openapi' | 'worked_example';

/** A passage ready to be embedded and stored. */
interface Chunk {
  /** The portal path the passage is cited at (without baseUrl). */
  path: string;
  /** Heading id for the deep link, when the section has one. */
  anchor?: string;
  /** Page title, or the spec title for OpenAPI chunks. */
  title: string;
  /** "Heading > Sub", or "METHOD /path" for OpenAPI chunks. */
  section?: string;
  kind: ChunkKind;
  /** Position of the chunk in the corpus, to keep the passages of one source in document order. */
  ordinal: number;
  /** The text that is embedded, searched and shown to the LLM: a context header line, then the body. */
  content: string;
  /** Tokens of `content` according to the embedding model. */
  tokens: number;
}

interface ChunkingOptions {
  /** Maximum tokens of a chunk, context header included. */
  maxTokens: number;
  /** Tokens of the end of a chunk repeated at the start of the next chunk of the same section. */
  overlapTokens: number;
}

/** A section-like unit of chunking: a context header and the pieces of its body (text or whole code blocks). */
interface ChunkGroup {
  path: string;
  anchor?: string;
  title: string;
  section?: string;
  kind: ChunkKind;
  /** First line of every chunk of the group, e.g. "Elevation > Request > Parameters". */
  header: string;
  units: ChunkUnit[];
}

interface ChunkUnit {
  text: string;
  /** Code is kept whole when it fits and never used as overlap. */
  isCode: boolean;
}

const UNIT_SEPARATOR = '\n\n';
// the smallest useful body budget; a header longer than maxTokens - this is truncated
const MIN_BODY_TOKENS = 32;

/** The chunks of a whole corpus: every page section, then one chunk (or a few) per OpenAPI operation. */
function chunkCorpus(corpus: AzimuthCorpus, counter: TokenCounter, options: ChunkingOptions): Chunk[] {
  const groups = [...corpus.pages.flatMap(pageToGroups), ...corpus.openapi.flatMap(chunkOpenApiSpec)];
  const chunks = groups.flatMap((group) => packGroup(group, counter, options));
  return chunks.map((chunk, ordinal) => ({ ...chunk, ordinal }));
}

/** One group per non-empty section; the page description joins the first section. */
function pageToGroups(page: CorpusPage): ChunkGroup[] {
  const groups: ChunkGroup[] = [];
  page.sections.forEach((section, index) => {
    const units = section.blocks.map(blockToUnit);
    if (index === 0 && page.description !== undefined && page.description.trim() !== '') {
      units.unshift({ text: page.description.trim(), isCode: false });
    }
    if (units.length === 0) {
      return;
    }
    groups.push({
      path: page.path,
      anchor: section.anchor,
      title: page.title,
      section: sectionLabel(section),
      kind: 'page',
      header: [page.title, ...section.headingPath].join(' > '),
      units,
    });
  });
  return groups;
}

function sectionLabel(section: CorpusSection): string | undefined {
  return section.headingPath.length > 0 ? section.headingPath.join(' > ') : undefined;
}

function tabsPrefix(tabs: string[] | undefined): string {
  return tabs !== undefined && tabs.length > 0 ? `[Tab: ${tabs.join(' > ')}]\n` : '';
}

function formatCode(language: string | null, code: string, title?: string): string {
  const titleLine = title !== undefined && title !== '' ? `File: ${title}\n` : '';
  return `${titleLine}\`\`\`${language ?? ''}\n${code.replace(/\n+$/, '')}\n\`\`\``;
}

function blockToUnit(block: CorpusBlock): ChunkUnit {
  if (block.type === 'code') {
    return { text: tabsPrefix(block.tabs) + formatCode(block.language, block.code, block.title), isCode: true };
  }
  return { text: tabsPrefix(block.tabs) + block.text.trim(), isCode: false };
}

/** Splits a unit that alone exceeds the body budget: text at natural boundaries, code by lines with the fence reopened. */
function splitUnit(unit: ChunkUnit, budget: number, counter: TokenCounter): ChunkUnit[] {
  if (!unit.isCode) {
    return splitToFit(unit.text, budget, counter).map((text) => ({ text: text.trim(), isCode: false }));
  }
  const match = /^(?<prefix>[\s\S]*?)```(?<lang>[^\n]*)\n(?<code>[\s\S]*)\n```$/.exec(unit.text);
  if (match?.groups === undefined) {
    return splitToFit(unit.text, budget, counter).map((text) => ({ text, isCode: true }));
  }
  const { prefix = '', lang = '', code = '' } = match.groups;
  // room for the prefix (tab label, file title) and the fences
  const codeBudget = Math.max(1, budget - counter.count(`${prefix}\`\`\`${lang}\n\n\`\`\``));
  return splitToFit(code, codeBudget, counter, ['\n', ' ', '']).map((piece) => ({
    text: `${prefix}\`\`\`${lang}\n${piece.replace(/\n+$/, '')}\n\`\`\``,
    isCode: true,
  }));
}

function truncateHeader(header: string, maxTokens: number, counter: TokenCounter): string {
  if (counter.count(header) <= maxTokens) {
    return header;
  }
  return splitToFit(header, maxTokens, counter, [' ', ''])[0] ?? '';
}

/**
 * Packs the units of a group into chunks of at most `maxTokens` (header included). Units are never merged across groups, so every
 * chunk has exactly one citation target. Consecutive chunks of a group overlap by the tail of the previous chunk's last text unit.
 */
function packGroup(group: ChunkGroup, counter: TokenCounter, options: ChunkingOptions): Omit<Chunk, 'ordinal'>[] {
  const header = truncateHeader(group.header, options.maxTokens - MIN_BODY_TOKENS, counter);
  const bodyBudget = options.maxTokens - counter.count(header + UNIT_SEPARATOR);
  const units = group.units.flatMap((unit) => (counter.count(unit.text) > bodyBudget ? splitUnit(unit, bodyBudget, counter) : [unit]));

  const bodies: string[][] = [];
  let current: string[] = [];
  let lastUnit: ChunkUnit | undefined;

  for (const unit of units) {
    const candidate = [...current, unit.text].join(UNIT_SEPARATOR);
    if (current.length > 0 && counter.count(candidate) > bodyBudget) {
      bodies.push(current);
      current = [];
      const overlap = lastUnit !== undefined && !lastUnit.isCode ? tailWithin(lastUnit.text, options.overlapTokens, counter) : '';
      if (overlap !== '' && counter.count([`…${overlap}`, unit.text].join(UNIT_SEPARATOR)) <= bodyBudget) {
        current.push(`…${overlap}`);
      }
    }
    current.push(unit.text);
    lastUnit = unit;
  }
  if (current.length > 0) {
    bodies.push(current);
  }

  return bodies.map((body) => {
    const content = `${header}${UNIT_SEPARATOR}${body.join(UNIT_SEPARATOR)}`;
    return {
      path: group.path,
      anchor: group.anchor,
      title: group.title,
      section: group.section,
      kind: group.kind,
      content,
      tokens: counter.count(content),
    };
  });
}

export { CHUNKER_VERSION, chunkCorpus, pageToGroups, formatCode, packGroup };
export type { ChunkKind, Chunk, ChunkingOptions, ChunkGroup, ChunkUnit };
