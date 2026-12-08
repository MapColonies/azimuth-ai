/**
 * Request check (MAPCO-12498): checks a pasted URL, curl command or JSON body against the OpenAPI specs of the Corpus.
 * Pure library: no I/O, no LLM. See `createRequestChecker` for the one-call entry point.
 */
export { createRequestChecker } from './checkRequest';
export type { RequestChecker } from './checkRequest';
export { parseRequest } from './parseRequest';
export { matchSpec, matchBodySignature } from './matchSpec';
export { validateRequest } from './validate';
export type { ValidationResult } from './validate';
export { suggestRequest } from './suggestRequest';
export type { SuggestOptions } from './suggestRequest';
export { buildSpecIndex } from './specIndex';
export type { SpecIndex, IndexedSpec, IndexedOperation } from './specIndex';
export { createRulesChecker } from './rules';
export type { RulesChecker, RulesOptions } from './rules';
export { analyzeAuth, findAuthenticationSource, findMentions, isPlaceholderCredential } from './auth';
export { buildHostKnowledge } from './hostKnowledge';
export type { HostKnowledge } from './hostKnowledge';
export { checkHost, isDocsHost } from './hostRules';
export { checkOgcRequest } from './ogcCheck';
export type { OgcFinding } from './ogcCheck';
export { suggestOgcRequest } from './ogcSuggest';
export { mineOgcTable, mineOgcTableOrFallback, ogcTableProblem, extractKvpExamples, renderOgcTable, normalizeRequestText } from './ogcMine';
export { OGC_TABLE } from './ogcTable';
export type * from './ogcTypes';
export { createPlaceholderResolver, deriveDocsPlaceholders, derivedPlaceholder } from './placeholders';
export type { HostPlaceholder, PlaceholderSource } from './placeholders';
export type * from './types';
