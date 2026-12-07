import { SUPPORTED_SCHEMA_VERSION, type AzimuthCorpus } from './types';

class CorpusValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CorpusValidationError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new CorpusValidationError(message);
  }
}

function validateBlock(block: unknown, where: string): void {
  check(isRecord(block), `${where}: a block must be an object`);
  check(isOptionalStringArray(block.tabs), `${where}: tabs must be an array of strings`);
  if (block.type === 'text') {
    check(typeof block.text === 'string', `${where}: a text block needs a string text`);
    return;
  }
  check(block.type === 'code', `${where}: unknown block type ${JSON.stringify(block.type)}`);
  check(typeof block.code === 'string', `${where}: a code block needs a string code`);
  check(block.language === null || typeof block.language === 'string', `${where}: language must be a string or null`);
  check(block.title === undefined || typeof block.title === 'string', `${where}: title must be a string`);
}

function validatePage(page: unknown, index: number): void {
  check(isRecord(page), `pages[${index}] must be an object`);
  const where = `page ${typeof page.path === 'string' ? page.path : `#${index}`}`;
  check(typeof page.path === 'string' && page.path.startsWith('/'), `${where}: path must be a string starting with /`);
  check(typeof page.title === 'string', `${where}: title must be a string`);
  check(page.description === undefined || typeof page.description === 'string', `${where}: description must be a string`);
  check(Array.isArray(page.sections), `${where}: sections must be an array`);
  page.sections.forEach((section: unknown, sectionIndex) => {
    const sectionWhere = `${where} section ${sectionIndex}`;
    check(isRecord(section), `${sectionWhere} must be an object`);
    check(Array.isArray(section.headingPath) && isOptionalStringArray(section.headingPath), `${sectionWhere}: headingPath must be strings`);
    check(section.anchor === undefined || typeof section.anchor === 'string', `${sectionWhere}: anchor must be a string`);
    // blocks may be empty (heading-only sections), see types.ts
    check(Array.isArray(section.blocks), `${sectionWhere}: blocks must be an array`);
    section.blocks.forEach((block: unknown, blockIndex) => validateBlock(block, `${sectionWhere} block ${blockIndex}`));
  });
}

function validateSpec(spec: unknown, index: number): void {
  check(isRecord(spec), `openapi[${index}] must be an object`);
  const where = `openapi spec ${typeof spec.id === 'string' ? spec.id : `#${index}`}`;
  check(typeof spec.id === 'string', `${where}: id must be a string`);
  check(typeof spec.title === 'string', `${where}: title must be a string`);
  check(typeof spec.path === 'string' && spec.path.startsWith('/'), `${where}: path must be a string starting with /`);
  check(typeof spec.specFile === 'string', `${where}: specFile must be a string`);
  check(isRecord(spec.spec), `${where}: spec must be an object`);
}

/**
 * Checks that a parsed `azimuth-corpus.json` follows contract v1. An unknown `schemaVersion` is rejected loudly, so a contract change
 * on the portal side never gets ingested half-understood.
 * @throws CorpusValidationError
 */
function validateCorpus(value: unknown): AzimuthCorpus {
  check(isRecord(value), 'the corpus must be a JSON object');
  check(
    value.schemaVersion === SUPPORTED_SCHEMA_VERSION,
    `unsupported corpus schemaVersion ${JSON.stringify(value.schemaVersion)}, this engine reads schemaVersion ${SUPPORTED_SCHEMA_VERSION}`
  );
  check(typeof value.version === 'string' && value.version.length > 0, 'the corpus version must be a non-empty string');
  check(Array.isArray(value.pages), 'pages must be an array');
  check(Array.isArray(value.openapi), 'openapi must be an array');
  value.pages.forEach(validatePage);
  value.openapi.forEach(validateSpec);
  return value as unknown as AzimuthCorpus;
}

export { CorpusValidationError, validateCorpus };
