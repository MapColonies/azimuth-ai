import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  createRequestChecker,
  createRulesChecker,
  type CorpusLike,
  type RequestCheckOptions,
  type RulesOptions,
  type SpecInput,
} from '@src/requestCheck';

interface CorpusSlice extends CorpusLike {
  sourceCorpusVersion: string;
  openapi: (SpecInput & { title: string })[];
}

const FIXTURE = path.join(__dirname, 'fixtures', 'corpus-slice.json');

/** The five specs and the doc code blocks of the real Corpus (MAPCO-12491), cut down to what the request check reads. */
function loadCorpusSlice(): CorpusSlice {
  return JSON.parse(readFileSync(FIXTURE, 'utf-8')) as CorpusSlice;
}

function specInputs(slice: CorpusSlice = loadCorpusSlice()): SpecInput[] {
  return slice.openapi.map(({ id, title, path: specPath, spec }) => ({ id, title, path: specPath, spec }));
}

const RULES_FIXTURE = path.join(__dirname, 'fixtures', 'rules-corpus-slice.json');

/** The OGC, host and authentication pages of the real Corpus (full text, MAPCO-12503), cut down to the blocks the rules read. */
function loadRulesSlice(): CorpusLike & { sourceCorpusVersion: string } {
  return JSON.parse(readFileSync(RULES_FIXTURE, 'utf-8')) as CorpusLike & { sourceCorpusVersion: string };
}

/** The pages of both slices (the rules slice wins where a page is in both): the corpus the rules checker learns hosts, the OGC table and the authentication page from. */
function mergedCorpus(): CorpusLike {
  const rules = loadRulesSlice();
  const own = new Set(rules.pages.map((page) => page.path));
  return { pages: [...rules.pages, ...loadCorpusSlice().pages.filter((page) => !own.has(page.path))] };
}

function createRules(options: RulesOptions = {}): ReturnType<typeof createRulesChecker> {
  return createRulesChecker(specInputs(), { corpus: mergedCorpus(), ...options });
}

function createChecker(options: RequestCheckOptions = {}): ReturnType<typeof createRequestChecker> {
  const slice = loadCorpusSlice();
  return createRequestChecker(specInputs(slice), { corpus: slice, ...options });
}

type Json = Record<string, unknown>;

/** A small OpenAPI document for behaviours the five real specs do not exercise (nullable, oneOf, 3.1, servers, header parameters ...). */
function miniSpec(overrides: { id?: string; paths?: Json; components?: Json; servers?: Json[]; openapi?: string } = {}): SpecInput {
  const id = overrides.id ?? 'mini-openapi';
  return {
    id,
    path: `/docs/Mini/${id}/api`,
    title: 'Mini',
    spec: {
      openapi: overrides.openapi ?? '3.0.1',
      info: { title: 'Mini', version: '1.0.0' },
      ...(overrides.servers !== undefined ? { servers: overrides.servers } : {}),
      paths: overrides.paths ?? {},
      components: overrides.components ?? {},
    },
  };
}

export { loadCorpusSlice, loadRulesSlice, mergedCorpus, specInputs, createChecker, createRules, miniSpec };
export type { CorpusSlice };
