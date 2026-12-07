import { injectable } from 'tsyringe';
import type { AzimuthCorpus } from './types';

/**
 * The Corpus the ingestion last found to be the active one, handed over so that nothing on the question path ever fetches it: the
 * ingestion has already downloaded, parsed and validated it. Only the version in the database counts: a Corpus that is published but
 * not ingested yet is never handed over, so what is held always agrees with the stored chunks.
 */
@injectable()
class ActiveCorpus {
  private held?: AzimuthCorpus;

  /** Called by the ingestion when `corpus` is the active ingestion (it just made it active, or found it already active). */
  public publish(corpus: AzimuthCorpus): void {
    this.held = corpus;
  }

  /** The held Corpus when it is of `version`, else nothing. */
  public of(version: string): AzimuthCorpus | undefined {
    return this.held?.version === version ? this.held : undefined;
  }
}

export { ActiveCorpus };
