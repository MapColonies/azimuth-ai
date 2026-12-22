import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import { describeError } from '@common/safeError';
import { ActiveCorpus, type HeldCorpus } from '@src/corpus/activeCorpus';
import { CorpusRepository } from '@src/corpus/corpusRepository';
import { createRulesChecker, type CheckResult, type RulesChecker, type SourceRef } from '@src/requestCheck';
import type { StoredChunk } from '@src/retrieval/indexes';
import { isMapColoniesRequest } from './pastedRequest';

/** Chunks of one page (or section) put among the sources, and in all: the prompt stays small. */
const MAX_CHUNKS_PER_PAGE = 3;
const MAX_FORCED_PAGES = 4;

/** What the check of a pasted message found, and the documentation it points at. */
interface PastedRequest {
  result: CheckResult;
  /** The passages of the pages the findings refer to (the matched spec, the authentication page, the OGC page, ...), to force into the sources. */
  forced: StoredChunk[];
  /**
   * The message holds a request to a MapColonies service (checked against a spec or the documented OGC parameters, or sent to a documented host).
   * Only then is the question on topic by itself: a bare "401" or "Unauthorized" in a message proves nothing about what it asks.
   */
  onTopic: boolean;
  /** The pages `forced` was read for, so findings can be tied to the numbered sources afterwards. */
  refs: SourceRef[];
}

interface LoadedChecker {
  corpusVersion: string;
  /** Undefined when building it failed: not tried again for this version. */
  checker?: RulesChecker;
}

/**
 * Runs the request check (`src/requestCheck/`) on a pasted message, with the OpenAPI specs and the docs of the active Corpus.
 *
 * Where the specs come from: the check needs the Corpus as published (the five specs and the code blocks of the docs, from which it
 * learns hosts and placeholders), while the database holds only chunks. The ingestion already fetched, parsed and validated that Corpus,
 * so it hands it over (`ActiveCorpus`, which also mines the OGC parameters from it) when it makes a version the active one, and the
 * checker is built from it once per version. Nothing on the question path fetches anything: a Corpus that is published but not ingested
 * yet is simply not the active one, and until the ingestion has made it active the question is checked against the active version, or,
 * if the ingestion has not handed one over yet (just after a start), goes on without the check. The check never fails a question.
 */
@injectable()
class PastedRequestService {
  private loaded?: LoadedChecker;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(ActiveCorpus) private readonly activeCorpus: ActiveCorpus,
    @inject(CorpusRepository) private readonly corpus: CorpusRepository
  ) {}

  /**
   * Checks `message` (already free of credentials) against the specs of the active Corpus and reads the pages its findings refer to.
   * Returns nothing when the message holds nothing the check has anything to say about, or when the check is not available.
   */
  public async inspect(message: string, active: { id: number; corpusVersion: string }): Promise<PastedRequest | undefined> {
    try {
      const checker = this.checkerFor(active.corpusVersion);
      if (checker === undefined) {
        return undefined;
      }
      const result = checker.check(message);
      if (!isNotable(result)) {
        return undefined;
      }
      const refs = pagesOf(result);
      return { result, refs, forced: await this.readPages(active.id, result, refs), onTopic: isMapColoniesRequest(result) };
    } catch (error) {
      // never the message: the error of a parser can quote it
      this.logger.error({ msg: 'request check failed, answering without it', err: describeError(error) });
      return undefined;
    }
  }

  private checkerFor(corpusVersion: string): RulesChecker | undefined {
    if (this.loaded?.corpusVersion === corpusVersion) {
      return this.loaded.checker;
    }
    const held = this.activeCorpus.of(corpusVersion);
    if (held === undefined) {
      return undefined;
    }
    const startedAt = performance.now();
    try {
      const checker = buildChecker(held);
      this.loaded = { corpusVersion, checker };
      this.logger.info({
        msg: 'request checker built',
        corpusVersion,
        specs: held.corpus.openapi.length,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return checker;
    } catch (error) {
      this.loaded = { corpusVersion };
      this.logger.warn({ msg: 'request checker not available, answers go without the request check', err: describeError(error) });
      return undefined;
    }
  }

  private async readPages(ingestionId: number, result: CheckResult, refs: SourceRef[]): Promise<StoredChunk[]> {
    const chunks: StoredChunk[] = [];
    if (result.spec !== undefined) {
      chunks.push(...(await this.corpus.findSpecChunks(ingestionId, result.spec.path, result.operation)));
    }
    for (const ref of refs.slice(0, MAX_FORCED_PAGES)) {
      let found = await this.corpus.findPageChunks(ingestionId, ref.path, { anchor: ref.anchor, limit: MAX_CHUNKS_PER_PAGE });
      if (found.length === 0 && ref.anchor !== undefined) {
        // the section was renamed in the docs: the page itself still says it
        found = await this.corpus.findPageChunks(ingestionId, ref.path, { limit: MAX_CHUNKS_PER_PAGE });
      }
      chunks.push(...found);
    }
    return chunks;
  }
}

function buildChecker({ corpus, ogcTable }: HeldCorpus): RulesChecker {
  return createRulesChecker(corpus.openapi, { corpus, ogcTable });
}

/**
 * Whether the answer has anything to take from the check: a request that was declined, one that was checked (valid or not), or a
 * finding of a rule. A message with a request that matches no spec and breaks no rule is an ordinary question.
 */
function isNotable(result: CheckResult): boolean {
  return result.status === 'unsupported' || result.status === 'checked' || result.status === 'ogc_checked' || result.problems.length > 0;
}

/** The pages to cite for a result, deduplicated: those the rules list, minus the spec's own API page (read as the spec's chunks). */
function pagesOf(result: CheckResult): SourceRef[] {
  const seen = new Set<string>();
  const refs: SourceRef[] = [];
  for (const ref of result.sources ?? []) {
    const key = `${ref.path}#${ref.anchor ?? ''}`;
    if (!seen.has(key) && ref.path !== result.spec?.path) {
      seen.add(key);
      refs.push(ref);
    }
  }
  return refs;
}

export { PastedRequestService, isNotable };
export type { PastedRequest };
