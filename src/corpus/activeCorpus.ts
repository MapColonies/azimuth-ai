import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import { mineOgcTableOrFallback, type OgcTable } from '@src/requestCheck';
import type { AzimuthCorpus } from './types';

interface HeldCorpus {
  corpus: AzimuthCorpus;
  /** The OGC parameter table mined from `corpus`, or the checked-in fallback. */
  ogcTable: OgcTable;
}

/**
 * The Corpus the ingestion last found to be the active one, handed over so that nothing on the question path ever fetches it: the
 * ingestion has already downloaded, parsed and validated it. Only the version in the database counts: a Corpus that is published but
 * not ingested yet is never handed over, so what is held always agrees with the stored chunks. The OGC parameter table of the request
 * check is mined from it here, so every replica derives the same table from the same Corpus.
 */
@injectable()
class ActiveCorpus {
  private held?: HeldCorpus;

  public constructor(@inject(SERVICES.LOGGER) private readonly logger: Logger) {}

  /** Called by the ingestion when `corpus` is the active ingestion (it just made it active, or found it already active). */
  public publish(corpus: AzimuthCorpus): void {
    // handed over again on every poll; the version is a hash of the content, so one mining per version is enough
    if (this.held?.corpus.version === corpus.version) {
      return;
    }
    const startedAt = performance.now();
    const { table, fallbackReason } = mineOgcTableOrFallback(corpus);
    const durationMs = Math.round(performance.now() - startedAt);
    if (fallbackReason !== undefined) {
      this.logger.warn({
        msg: 'OGC parameters could not be mined from the corpus, the request check uses the checked-in table',
        corpusVersion: corpus.version,
        reason: fallbackReason,
        durationMs,
      });
    } else {
      this.logger.info({
        msg: 'OGC parameters mined from the corpus',
        corpusVersion: corpus.version,
        operations: table.services.reduce((count, service) => count + service.operations.length, 0),
        examples: table.services.reduce((count, service) => count + service.examples.length, 0),
        durationMs,
      });
    }
    this.held = { corpus, ogcTable: table };
  }

  /** The held Corpus and its OGC table when it is of `version`, else nothing. */
  public of(version: string): HeldCorpus | undefined {
    return this.held?.corpus.version === version ? this.held : undefined;
  }
}

export { ActiveCorpus };
export type { HeldCorpus };
