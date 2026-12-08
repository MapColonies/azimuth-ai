import type { Logger } from '@map-colonies/js-logger';
import { inject, injectable } from 'tsyringe';
import type { Pool } from 'pg';
import { SERVICES } from '@common/constants';
import { CorpusRepository } from '@src/corpus/corpusRepository';

interface HealthStatus {
  status: 'ok' | 'degraded' | 'down';
  db: 'up' | 'down';
  pgvector: { available: boolean; installed: boolean };
  /** The active (searchable) corpus; version is null before the first ingestion. */
  corpus: { version: string | null; chunks: number };
}

const NO_CORPUS = { version: null, chunks: 0 };

const PGVECTOR_EXTENSION = 'vector';

@injectable()
class HealthManager {
  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PG_POOL) private readonly pool: Pool,
    @inject(CorpusRepository) private readonly corpusRepository: CorpusRepository
  ) {}

  /**
   * Whether the database accepts connections and queries. Used by the readiness probe.
   * @throws when the database is unreachable
   */
  public async checkDbConnectivity(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  /**
   * The full health report. It never throws: an unreachable database is reported as `down`.
   * `available` is about the Postgres server (pg_available_extensions), `installed` about the connected database (pg_extension).
   */
  public async getHealth(): Promise<HealthStatus> {
    try {
      const { rows } = await this.pool.query<{ available: boolean; installed: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = $1) AS available,
                EXISTS (SELECT 1 FROM pg_extension WHERE extname = $1) AS installed`,
        [PGVECTOR_EXTENSION]
      );
      const { available, installed } = rows[0] ?? { available: false, installed: false };
      return { status: installed ? 'ok' : 'degraded', db: 'up', pgvector: { available, installed }, corpus: await this.getCorpus() };
    } catch (error) {
      this.logger.error({ msg: 'health check could not reach the database', err: error });
      return { status: 'down', db: 'down', pgvector: { available: false, installed: false }, corpus: NO_CORPUS };
    }
  }

  private async getCorpus(): Promise<HealthStatus['corpus']> {
    try {
      const active = await this.corpusRepository.getActive();
      return active === null ? NO_CORPUS : { version: active.corpusVersion, chunks: active.chunkCount };
    } catch {
      // e.g. a database without the corpus tables (migrations not applied): not an outage of its own
      return NO_CORPUS;
    }
  }
}

export { HealthManager };
export type { HealthStatus };
