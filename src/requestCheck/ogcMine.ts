/* eslint-disable @typescript-eslint/no-magic-numbers -- text mining: regex group indexes and string offsets */
import type { CorpusLike } from './types';
import type { OgcExample, OgcOperation, OgcParam, OgcServiceName, OgcServiceTable, OgcTable } from './ogcTypes';
import { OGC_TABLE } from './ogcTable';

/**
 * Mines the OGC key-value parameter table from the Corpus.
 *
 * The engine mines it from every Corpus version it loads (`mineOgcTableOrFallback`), so the check follows the docs. The checked-in table
 * (`ogcTable.ts`, also an output of `mineOgcTable`) is only the fallback for a Corpus whose OGC pages cannot be mined.
 *
 * What is read from the docs:
 *  - the operation tables of the protocol pages (`/docs/ogc/protocols/ogc-wfs|wmts|csw`): names, supported versions, "Supported" and the bindings of CSW;
 *  - the parameter tables of the WFS page (`Is Required`, "one of ...", "use typeName for WFS 1.1.0 and earlier");
 *  - every key-value request written in a code block anywhere in the docs (the `OgcExample`s). Where there is no parameter table (WMTS, CSW), the
 *    parameters of an operation are the ones its examples use, and a parameter is required when every example of the operation has it;
 *  - the "READ-ONLY ... with the `GetCapabilities` and `GetTile` operations" sentences, which limit what the MapColonies services provide;
 *  - `version` attributes of the CSW XML examples and `/wmts/1.0.0/` paths, for the versions of services without a table.
 */

const SERVICES: OgcServiceName[] = ['WMTS', 'WFS', 'CSW'];

/** Credentials are the business of the auth rules, never a parameter of the table. */
const CREDENTIAL_PARAM = /^(?:token|x-api-key|api[_-]?key|apikey|access[_-]?token)$/i;
const COMMON_NAMES = ['service', 'version', 'request'] as const;

interface Located {
  page: string;
  title: string;
  anchor?: string;
  headingPath: string[];
  index: number;
}
type TextBlock = Located & { type: 'text'; text: string };
type CodeBlock = Located & { type: 'code'; code: string };

function* blocksOf(corpus: CorpusLike): Generator<TextBlock | CodeBlock> {
  const pages = [...corpus.pages].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const page of pages) {
    let index = 0;
    for (const section of page.sections) {
      for (const block of section.blocks) {
        const where: Located = {
          page: page.path,
          title: page.title ?? '',
          ...(section.anchor !== undefined ? { anchor: section.anchor } : {}),
          headingPath: section.headingPath ?? [],
          index: index++,
        };
        if (block.type === 'text' && 'text' in block) {
          yield { ...where, type: 'text', text: block.text };
        } else if (block.type === 'code' && 'code' in block) {
          yield { ...where, type: 'code', code: block.code };
        }
      }
    }
  }
}

/* ---------- markdown tables ---------- */

interface MarkdownTable {
  header: string[];
  rows: string[][];
}

function cleanCell(cell: string): string {
  return cell
    .replace(/\\\|/g, '|')
    .replace(/\*\*|`/g, '')
    .trim();
}

function parseTables(text: string): MarkdownTable[] {
  const tables: MarkdownTable[] = [];
  let current: string[][] = [];
  const flush = (): void => {
    const [header, separator, ...rows] = current;
    if (header !== undefined && separator?.every((cell) => /^:?-{2,}:?$/.test(cell)) === true) {
      tables.push({ header, rows });
    }
    current = [];
  };
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('|')) {
      current.push(
        trimmed
          .replace(/^\||\|$/g, '')
          .split(/(?<!\\)\|/)
          .map(cleanCell)
      );
    } else {
      flush();
    }
  }
  flush();
  return tables;
}

/* ---------- reading the descriptions of a parameter table ---------- */

function unquote(token: string): string {
  return token.replace(/^[\s"'`]+|[\s"'`.]+$/g, '');
}

/** "choose one of (`a`, `b`)", "one of 1.0.0, 1.1.0", "The possible values ... are "results" and "hits"". */
function extractValues(description: string): string[] | undefined {
  const oneOf = /\bone of\s*\(?([^()]*)/i.exec(description)?.[1];
  const possible = /possible values[^"`]*?((?:["`][^"`]+["`](?:\s*(?:,|and)\s*)?)+)/i.exec(description)?.[1];
  const list = oneOf ?? possible;
  if (list === undefined) {
    return undefined;
  }
  const quoted = [...list.matchAll(/[`"]([^`"]+)[`"]/g)].map((match) => match[1] ?? '');
  const values = (quoted.length > 0 ? quoted : list.split(/,|\band\b/)).map(unquote).filter((value) => value.length > 0);
  return values.length > 0 ? values : undefined;
}

function extractFixedValue(description: string): string | undefined {
  return /\bvalue is (?!one of)`?([\w.-]+)`?/i.exec(description)?.[1];
}

/** "(use typeName for WFS 1.1.0 and earlier)", "Use maxFeatures parameter for WFS versions earlier than 2.0.0". */
function extractAliases(description: string): string[] {
  return [...description.matchAll(/\buse\s+`?(\w+)`?(?:\s+parameter)?\s+for\s+WFS\b/gi)]
    .map((match) => match[1] ?? '')
    .filter((name) => name.length > 0);
}

function extractKind(description: string): OgcParam['kind'] {
  if (/bbox=a1,b1,a2,b2/i.test(description)) {
    return 'bbox';
  }
  if (/\b(?:maximum )?number of (?:features|records)\b|\bindex from which\b/i.test(description)) {
    return 'integer';
  }
  return undefined;
}

function paramFromRow(header: string[], row: string[]): OgcParam | undefined {
  const cell = (name: RegExp): string => row[header.findIndex((title) => name.test(title))] ?? '';
  const name = cell(/^parameter$/i);
  if (name.length === 0 || CREDENTIAL_PARAM.test(name)) {
    return undefined;
  }
  const description = cell(/^description$/i);
  const values = extractValues(description);
  const fixed = extractFixedValue(description);
  const aliases = extractAliases(description);
  const kind = extractKind(description);
  return {
    name,
    required: /^yes$/i.test(cell(/required/i)),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(values !== undefined ? { values } : fixed !== undefined ? { values: [fixed] } : {}),
    ...(kind !== undefined ? { kind } : {}),
    source: 'table',
  };
}

/* ---------- key-value examples ---------- */

const HOST_PATTERN = String.raw`https?:\/\/[^\/\s'"\x60<>?)\]]+|<[^<>\s]+>|\[[^\]\s]+\]`;
const KVP_URL = new RegExp(String.raw`(${HOST_PATTERN})?(\/[^\s'"\x60<>?)\]]*)\?([^\s'"\x60)\]]*)`, 'g');
/** Docs write a long request over several lines: `...wfs?\n    service=wfs&\n    version=2.0.0`. */
const LINE_BREAK_IN_QUERY = /([?&])[ \t]*\r?\n[ \t]*(?=[\w%.[\]-]+=)/g;

/** The docs' multi-line key-value layout joined into one line, so a pasted `<WFS_SERVICE_URL>/wfs?\n    service=wfs&\n    ...` reads as one URL. */
function joinQueryLines(text: string): string {
  return text.replace(LINE_BREAK_IN_QUERY, '$1');
}

/** `[YOUR_MAPPROXY_URL]/service?...`: some pages of the docs write the host placeholder in square brackets; the rest of the library reads `<NAME_URL>`. */
const BRACKET_HOST = /\[([A-Za-z0-9][A-Za-z0-9_-]{0,80})\](?=\/)/g;
const HOST_WORD = /URL|HOST/;

function bracketHostsToAngle(text: string): string {
  return text.replace(BRACKET_HOST, (whole, name: string) => (HOST_WORD.test(name) ? `<${name}>` : whole));
}

/** A pasted request as the library reads it: the multi-line query of the docs on one line, and host placeholders in angle brackets. */
function normalizeRequestText(text: string): string {
  return bracketHostsToAngle(joinQueryLines(text));
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

type RawExample = OgcExample & { text: string };

/** Every key-value OGC request in the code blocks of the Corpus, with the text as the docs write it. */
function extractKvpExamples(corpus: CorpusLike): RawExample[] {
  const examples: RawExample[] = [];
  for (const block of blocksOf(corpus)) {
    if (block.type !== 'code') {
      continue;
    }
    const code = joinQueryLines(block.code);
    for (const match of code.matchAll(KVP_URL)) {
      const [text, host, path, query] = match;
      const params = (query ?? '')
        .split('&')
        .filter((pair) => pair.includes('='))
        .map((pair) => {
          const separator = pair.indexOf('=');
          return { name: decode(pair.slice(0, separator)), value: decode(pair.slice(separator + 1)) };
        });
      const service = params.find((param) => param.name.toLowerCase() === 'service')?.value.toUpperCase();
      const request = params.find((param) => param.name.toLowerCase() === 'request')?.value;
      if (path === undefined || request === undefined || !SERVICES.includes(service as OgcServiceName)) {
        continue;
      }
      examples.push({
        service: service as OgcServiceName,
        request,
        ...(host !== undefined ? { host } : {}),
        path,
        params: params.filter((param) => !CREDENTIAL_PARAM.test(param.name)),
        page: block.page,
        ...(block.anchor !== undefined ? { anchor: block.anchor } : {}),
        headingPath: block.headingPath,
        text: bracketHostsToAngle(text),
      });
    }
  }
  return examples;
}

/* ---------- one service ---------- */

function isPlaceholder(value: string): boolean {
  return /^[<[{][^<>[\]{}\s]+[>\]}]$/.test(value);
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

interface ServiceSources {
  /** Tables of the protocol page: the page, the section heading (anchor) and the table. */
  tables: { page: string; headingPath: string[]; anchor?: string; table: MarkdownTable }[];
  /** `READ-ONLY ... with the X and Y operations`: what the MapColonies service provides. */
  providedOperations?: string[];
  versionsFromText: string[];
}

function collectSources(service: OgcServiceName, corpus: CorpusLike): ServiceSources {
  const lower = service.toLowerCase();
  const protocolPage = new RegExp(`^/docs/ogc/protocols/ogc-${lower}(?:/|$)`);
  const sources: ServiceSources = { tables: [], versionsFromText: [] };
  for (const block of blocksOf(corpus)) {
    const text = block.type === 'text' ? block.text : block.code;
    if (block.type === 'text' && protocolPage.test(block.page)) {
      for (const table of parseTables(block.text)) {
        sources.tables.push({
          page: block.page,
          headingPath: block.headingPath,
          ...(block.anchor !== undefined ? { anchor: block.anchor } : {}),
          table,
        });
      }
    }
    if (block.type === 'text') {
      const sentence = new RegExp(
        String.raw`\[${service}\]\([^)]*\)\s+protocol which is a \W*READ-ONLY[^]*?\bwith the ((?:\x60\w+\x60[,\s]*(?:and\s+)?)+)operations`,
        'i'
      ).exec(text);
      if (sentence?.[1] !== undefined) {
        sources.providedOperations = [...sentence[1].matchAll(/`(\w+)`/g)].map((match) => match[1] ?? '');
      }
    }
    if (service === 'WMTS') {
      sources.versionsFromText.push(...[...text.matchAll(/\/wmts\/(\d+(?:\.\d+)+)\//gi)].map((match) => match[1] ?? ''));
    }
    if (service === 'CSW' && block.type === 'code') {
      for (const tag of text.matchAll(/<csw:[A-Za-z]+\b([^>]*)>/g)) {
        if (/\bservice="CSW"/.test(tag[1] ?? '')) {
          const version = /\bversion="([^"]+)"/.exec(tag[1] ?? '')?.[1];
          if (version !== undefined) {
            sources.versionsFromText.push(version);
          }
        }
      }
    }
  }
  return sources;
}

function canonical(name: string, known: string[]): string {
  return known.find((candidate) => candidate.toLowerCase() === name.toLowerCase()) ?? name;
}

function mineService(service: OgcServiceName, corpus: CorpusLike, allExamples: RawExample[]): OgcServiceTable | undefined {
  const sources = collectSources(service, corpus);
  const examples = allExamples.filter((example) => example.service === service);

  /* operations */
  const operations: OgcOperation[] = [];
  let page = '';
  for (const { page: tablePage, anchor, table } of sources.tables) {
    const first = table.header[0]?.toLowerCase();
    if (first !== 'operation' && first !== 'request') {
      continue;
    }
    page = page === '' ? tablePage : page;
    const versionColumn = table.header.findIndex((title) => /version/i.test(title));
    const supportedColumn = table.header.findIndex((title) => /^supported$/i.test(title));
    const bindingColumn = table.header.findIndex((title) => /binding/i.test(title));
    for (const row of table.rows) {
      const name = (row[0] ?? '').replace(/\s*\(optional\)\s*/i, '').trim();
      if (name.length === 0) {
        continue;
      }
      const versions = (row[versionColumn] ?? '').match(/\d+\.\d+(?:\.\d+)?/g) ?? [];
      const provided = sources.providedOperations;
      operations.push({
        name,
        supported:
          supportedColumn >= 0
            ? /^yes$/i.test(row[supportedColumn] ?? '')
            : provided !== undefined
              ? provided.some((op) => op.toLowerCase() === name.toLowerCase())
              : true,
        kvp: bindingColumn >= 0 ? /GET\s*\(KVP\)/i.test(row[bindingColumn] ?? '') : true,
        ...(versionColumn >= 0 && versions.length > 0 ? { versions } : {}),
        params: [],
        listed: 'none',
        ...(anchor !== undefined ? { anchor } : {}),
      });
    }
  }
  if (operations.length === 0 && examples.length === 0) {
    return undefined;
  }
  // an operation the examples use but the table does not name
  for (const example of examples) {
    if (!operations.some((operation) => operation.name.toLowerCase() === example.request.toLowerCase())) {
      operations.push({ name: example.request, supported: true, kvp: true, params: [], listed: 'none' });
    }
  }
  const operationNames = operations.map((operation) => operation.name);

  /* parameter tables: the page-level table is the service-wide one, a table under an operation heading is that operation's */
  const common = new Map<string, OgcParam>();
  for (const { headingPath, anchor, table } of sources.tables) {
    if (!/^parameter$/i.test(table.header[0] ?? '')) {
      continue;
    }
    const params = table.rows.map((row) => paramFromRow(table.header, row)).filter((param): param is OgcParam => param !== undefined);
    const owner = operations.find((operation) => operation.name.toLowerCase() === (headingPath[headingPath.length - 1] ?? '').toLowerCase());
    if (owner === undefined) {
      params.forEach((param) => common.set(param.name.toLowerCase(), param));
    } else {
      owner.params.push(...params);
      owner.listed = 'table';
      if (anchor !== undefined) {
        owner.anchor = anchor;
      }
    }
  }

  /* examples fill in what the tables do not say, and are the only source for services without a table */
  const requiredInAll = (list: RawExample[], name: string): boolean =>
    list.length > 0 && list.every((example) => example.params.some((param) => param.name.toLowerCase() === name));
  const distinctValues = (name: string): string[] =>
    unique(
      examples.flatMap((example) =>
        example.params.filter((param) => param.name.toLowerCase() === name && !isPlaceholder(param.value)).map((param) => param.value)
      )
    );

  for (const operation of operations) {
    const own = examples.filter((example) => example.request.toLowerCase() === operation.name.toLowerCase());
    if (own.length === 0) {
      continue;
    }
    if (operation.listed === 'none') {
      operation.listed = 'example';
    }
    const names = unique(own.flatMap((example) => example.params.map((param) => param.name))).filter(
      (name) => !COMMON_NAMES.some((common) => common === name.toLowerCase())
    );
    for (const name of names) {
      const known = operation.params.find((param) =>
        [param.name, ...(param.aliases ?? [])].some((documented) => documented.toLowerCase() === name.toLowerCase())
      );
      if (known !== undefined) {
        continue;
      }
      operation.params.push({
        name: canonical(
          name,
          own.flatMap((example) => example.params.map((param) => param.name))
        ),
        required: operation.listed === 'example' && requiredInAll(own, name.toLowerCase()),
        source: 'example',
      });
    }
    // a service-wide parameter that is required by the examples of this operation but not for the service as a whole (WMTS `version` of GetTile)
    for (const name of COMMON_NAMES) {
      if (requiredInAll(own, name) && common.get(name)?.required !== true && !requiredInAll(examples, name)) {
        operation.params.push({ name, required: true, source: 'example' });
      }
    }
  }

  /* the service-wide parameters */
  const commonParams: OgcParam[] = COMMON_NAMES.map((name) => {
    const fromTable = common.get(name);
    const values =
      name === 'service'
        ? (fromTable?.values ?? unique([service, ...distinctValues('service')]))
        : name === 'request'
          ? undefined
          : (fromTable?.values ?? unique([...distinctValues('version'), ...sources.versionsFromText]));
    return {
      name: fromTable?.name ?? name,
      required: fromTable?.required ?? requiredInAll(examples, name),
      ...(values !== undefined && values.length > 0 ? { values } : {}),
      source: fromTable !== undefined ? 'table' : 'example',
    } satisfies OgcParam;
  });

  const versions = commonParams.find((param) => param.name.toLowerCase() === 'version')?.values ?? [];
  for (const operation of operations) {
    operation.name = canonical(operation.name, operationNames);
  }
  return {
    service,
    versions,
    common: commonParams,
    operations,
    examples: examples.map(({ text: _text, ...example }) => example),
    page,
  };
}

/** Mines the table from a Corpus (or the slice of it that holds the OGC pages). */
function mineOgcTable(corpus: CorpusLike): OgcTable {
  const examples = extractKvpExamples(corpus);
  const services = SERVICES.map((service) => mineService(service, corpus, examples)).filter((table): table is OgcServiceTable => table !== undefined);
  return { services };
}

/**
 * What the OGC standards require of every WMTS, WFS and CSW endpoint: the operations and the key-value parameters the check is mostly used for.
 * They come from the standards, not the docs, so a mined table without one of them means the pages could not be read (a restructured table,
 * a moved page), not that the services changed. Parameters count when listed at all: whether one is required is read from the docs.
 */
const MANDATORY: { service: OgcServiceName; operations: { name: string; params: string[] }[] }[] = [
  {
    service: 'WMTS',
    operations: [
      { name: 'GetCapabilities', params: [] },
      { name: 'GetTile', params: ['Layer', 'Style', 'Format', 'TileMatrixSet', 'TileMatrix', 'TileRow', 'TileCol'] },
    ],
  },
  {
    service: 'WFS',
    operations: [
      { name: 'GetCapabilities', params: [] },
      { name: 'GetFeature', params: ['typeNames'] },
    ],
  },
  {
    service: 'CSW',
    operations: [
      { name: 'GetCapabilities', params: [] },
      { name: 'GetRecords', params: [] },
    ],
  },
];

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Why the check cannot rely on `table`, or nothing when it can. */
function ogcTableProblem(table: OgcTable): string | undefined {
  for (const { service: name, operations } of MANDATORY) {
    const service = table.services.find((candidate) => candidate.service === name);
    if (service === undefined) {
      return `no ${name} service`;
    }
    // without the protocol page's tables, WFS loses its parameter table and problems would cite no page
    if (service.page === '') {
      return `no operation table on the ${name} protocol page`;
    }
    for (const { name: operationName, params } of operations) {
      const operation = service.operations.find((candidate) => sameName(candidate.name, operationName));
      if (operation === undefined) {
        return `no ${name} ${operationName} operation`;
      }
      const missing = params.find(
        (param) => !operation.params.some((listed) => [listed.name, ...(listed.aliases ?? [])].some((documented) => sameName(documented, param)))
      );
      if (missing !== undefined) {
        return `no ${missing} parameter in ${name} ${operationName}`;
      }
    }
  }
  return undefined;
}

/** The table mined from `corpus`, or the checked-in `OGC_TABLE` and the reason when mining throws or gives a table that fails `ogcTableProblem`. */
function mineOgcTableOrFallback(corpus: CorpusLike): { table: OgcTable; fallbackReason?: string } {
  let mined: OgcTable;
  try {
    mined = mineOgcTable(corpus);
  } catch (error) {
    return { table: OGC_TABLE, fallbackReason: `mining threw ${error instanceof Error ? error.name : typeof error}` };
  }
  const problem = ogcTableProblem(mined);
  return problem === undefined ? { table: mined } : { table: OGC_TABLE, fallbackReason: problem };
}

/** The source of `ogcTable.ts`, with the provenance comment. Run through prettier after writing. */
function renderOgcTable(table: OgcTable, provenance: { corpusVersion?: string }): string {
  return `/**
 * Fallback OGC key-value parameter table for WMTS, WFS and CSW. GENERATED, do not edit by hand.
 *
 * The engine mines the table from each Corpus version it loads and uses this one only when that fails or the mined table lacks what the OGC
 * standards require (\`mineOgcTableOrFallback\` in \`ogcMine.ts\`, which logs a warning).
 *
 * Mined by \`mineOgcTable\` from the Corpus${provenance.corpusVersion !== undefined ? ` (version ${provenance.corpusVersion})` : ''} slice of the pages
 * \`/docs/ogc/protocols/ogc-wfs\`, \`/docs/ogc/protocols/ogc-wmts\`, \`/docs/ogc/protocols/ogc-csw/ogc-csw\` (operation and parameter tables),
 * the key-value requests written in code blocks of the Raster map service, Layer parts, Vector query and CSW example pages, and the sentences that say
 * the MapColonies WFS and WMTS services are read-only (\`tests/unit/requestCheck/fixtures/rules-corpus-slice.json\`). To regenerate from the slice run
 * \`UPDATE_OGC_TABLE=1 npx vitest run --project unit tests/unit/requestCheck/ogcTable.spec.ts\` and then \`npx prettier --write src/requestCheck/ogcTable.ts\`.
 *
 * Provenance of each entry: \`source: 'table'\` is a parameter table, \`'example'\` a key-value example (a parameter is required when every example of the operation
 * has it), \`listed\` says which of the two an operation's parameters come from. \`kind\` is read from the parameter's description.
 */
import type { OgcTable } from './ogcTypes';

const OGC_TABLE: OgcTable = ${JSON.stringify(table, null, 2)};

export { OGC_TABLE };
`;
}

export {
  mineOgcTable,
  mineOgcTableOrFallback,
  ogcTableProblem,
  extractKvpExamples,
  renderOgcTable,
  joinQueryLines,
  normalizeRequestText,
  isPlaceholder,
  SERVICES,
  CREDENTIAL_PARAM,
};
export type { RawExample };
