import { inject, injectable } from 'tsyringe';
import type { Pool } from 'pg';
import { SERVICES } from '@common/constants';
import type { StoredChunk } from '@src/retrieval/indexes';
import type { Chunk, ChunkKind } from './chunking/chunker';

// arbitrary constant shared by every replica, so only one of them ingests at a time; the lock is per schema (second key), so
// deployments (or test runs) in other schemas of the same database never block each other
const INGESTION_ADVISORY_LOCK_ID = 727_463_002;
// rows per INSERT; 10 parameters each stays far below the 65535 parameters limit
const INSERT_BATCH_SIZE = 200;

/** What the stored vectors were built from; a corpus is re-ingested when any of it changes. */
interface IngestionFingerprint {
  corpusVersion: string;
  embeddingModel: string;
  embeddingDimensions: number;
  chunkerVersion: number;
  /** Hash of the Worked examples file the ingestion holds the examples of; null or absent: none (MAPCO-12500). */
  examplesHash?: string | null;
  /** Hash of the Seed set file the examples were checked against; null or absent: none. */
  seedSetHash?: string | null;
}

interface ActiveIngestion extends IngestionFingerprint {
  id: number;
  chunkCount: number;
  activatedAt: Date;
}

interface EmbeddedChunk extends Chunk {
  embedding: number[];
}

interface IngestionRow {
  id: string;
  corpusVersion: string;
  embeddingModel: string;
  embeddingDimensions: number;
  chunkerVersion: number;
  examplesHash: string | null;
  seedSetHash: string | null;
  chunkCount: number;
  activatedAt: Date;
}

interface StoredChunkRow {
  id: string;
  path: string;
  anchor: string | null;
  title: string;
  section: string | null;
  kind: ChunkKind;
  ordinal: number;
  content: string;
}

const STORED_CHUNK_COLUMNS = 'id, path, anchor, title, section, kind, ordinal, content';

function toStoredChunk(row: StoredChunkRow): StoredChunk {
  return {
    id: Number(row.id),
    path: row.path,
    anchor: row.anchor ?? undefined,
    title: row.title,
    section: row.section ?? undefined,
    kind: row.kind,
    ordinal: row.ordinal,
    content: row.content,
  };
}

function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

/** Storage of the ingested corpus (see migrations/0002_corpus.sql). */
@injectable()
class CorpusRepository {
  public constructor(@inject(SERVICES.PG_POOL) private readonly pool: Pool) {}

  /** The ingestion searches run against, or null before the first ingestion. */
  public async getActive(): Promise<ActiveIngestion | null> {
    const { rows } = await this.pool.query<IngestionRow>(
      `SELECT id, corpus_version AS "corpusVersion", embedding_model AS "embeddingModel", embedding_dimensions AS "embeddingDimensions",
              chunker_version AS "chunkerVersion", examples_hash AS "examplesHash", seed_set_hash AS "seedSetHash",
              chunk_count AS "chunkCount", activated_at AS "activatedAt"
         FROM corpus_ingestions WHERE status = 'active'`
    );
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    // bigserial comes back as a string
    return { ...row, id: Number(row.id) };
  }

  /**
   * Runs `work` while holding the ingestion advisory lock, so replicas never ingest concurrently.
   * @returns `{ acquired: false }` without running `work` when another process holds the lock
   */
  public async withIngestionLock<T>(work: () => Promise<T>): Promise<{ acquired: true; result: T } | { acquired: false }> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1, hashtext(current_schema())) AS locked', [
        INGESTION_ADVISORY_LOCK_ID,
      ]);
      if (rows[0]?.locked !== true) {
        return { acquired: false };
      }
      try {
        return { acquired: true, result: await work() };
      } finally {
        await client.query('SELECT pg_advisory_unlock($1, hashtext(current_schema()))', [INGESTION_ADVISORY_LOCK_ID]);
      }
    } finally {
      client.release();
    }
  }

  /** Removes ingestions left `loading` by a crashed run. Call it only while holding the ingestion lock. */
  public async deleteAbandoned(): Promise<number> {
    const { rowCount } = await this.pool.query(`DELETE FROM corpus_ingestions WHERE status = 'loading'`);
    return rowCount ?? 0;
  }

  public async createLoading(fingerprint: IngestionFingerprint): Promise<number> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO corpus_ingestions (corpus_version, embedding_model, embedding_dimensions, chunker_version, examples_hash, seed_set_hash, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'loading') RETURNING id`,
      [
        fingerprint.corpusVersion,
        fingerprint.embeddingModel,
        fingerprint.embeddingDimensions,
        fingerprint.chunkerVersion,
        fingerprint.examplesHash ?? null,
        fingerprint.seedSetHash ?? null,
      ]
    );
    return Number(rows[0]?.id);
  }

  /**
   * Copies the corpus chunks (every kind but `worked_example`) of an ingestion into a `loading` one, embeddings included: when only the
   * Worked examples changed, the corpus is not chunked and embedded again.
   * @returns how many chunks were copied
   */
  public async copyCorpusChunks(fromIngestionId: number, toIngestionId: number): Promise<number> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO corpus_chunks (ingestion_id, ordinal, kind, path, anchor, title, section, content, tokens, embedding)
       SELECT $2, ordinal, kind, path, anchor, title, section, content, tokens, embedding
         FROM corpus_chunks WHERE ingestion_id = $1 AND kind <> 'worked_example'`,
      [fromIngestionId, toIngestionId]
    );
    return rowCount ?? 0;
  }

  public async insertChunks(ingestionId: number, chunks: readonly EmbeddedChunk[]): Promise<void> {
    for (let start = 0; start < chunks.length; start += INSERT_BATCH_SIZE) {
      const batch = chunks.slice(start, start + INSERT_BATCH_SIZE);
      const values: unknown[] = [];
      const tuples = batch.map((chunk) => {
        const row = [
          ingestionId,
          chunk.ordinal,
          chunk.kind,
          chunk.path,
          chunk.anchor ?? null,
          chunk.title,
          chunk.section ?? null,
          chunk.content,
          chunk.tokens,
          toVectorLiteral(chunk.embedding),
        ];
        const placeholders = row.map((value) => {
          values.push(value);
          return `$${values.length}`;
        });
        // the last column is the embedding
        placeholders.push(`${placeholders.pop() as string}::vector`);
        return `(${placeholders.join(', ')})`;
      });
      await this.pool.query(
        `INSERT INTO corpus_chunks (ingestion_id, ordinal, kind, path, anchor, title, section, content, tokens, embedding) VALUES ${tuples.join(', ')}`,
        values
      );
    }
  }

  /** The atomic swap: in one transaction the previous active ingestion is retired and this one becomes active. */
  public async activate(ingestionId: number, chunkCount: number): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE corpus_ingestions SET status = 'retired' WHERE status = 'active'`);
      await client.query(`UPDATE corpus_ingestions SET status = 'active', chunk_count = $2, activated_at = now() WHERE id = $1`, [
        ingestionId,
        chunkCount,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The chunks of one page (or API reference) of the ingestion, in document order: all of it, or only the section with the heading
   * `anchor`; Worked examples linked to the page are not part of it. The pasted request check reads them to put the page its finding refers to among the sources of the answer.
   */
  public async findPageChunks(ingestionId: number, path: string, options: { anchor?: string; limit: number }): Promise<StoredChunk[]> {
    const { rows } = await this.pool.query<StoredChunkRow>(
      `SELECT ${STORED_CHUNK_COLUMNS} FROM corpus_chunks
        WHERE ingestion_id = $1 AND path = $2 AND kind <> 'worked_example' AND ($3::text IS NULL OR anchor = $3)
        ORDER BY ordinal LIMIT $4`,
      [ingestionId, path, options.anchor ?? null, options.limit]
    );
    return rows.map(toStoredChunk);
  }

  /**
   * The chunks of an OpenAPI spec of the ingestion (all cited at the spec's API reference page `path`): its overview and, when an
   * `operation` such as `GET /lookup/coordinates` is given, the chunk of that operation.
   */
  public async findSpecChunks(ingestionId: number, path: string, operation?: string): Promise<StoredChunk[]> {
    const { rows } = await this.pool.query<StoredChunkRow>(
      `SELECT ${STORED_CHUNK_COLUMNS} FROM corpus_chunks
        WHERE ingestion_id = $1 AND path = $2 AND kind = 'openapi' AND (section IS NULL OR section = $3)
        ORDER BY ordinal`,
      [ingestionId, path, operation ?? null]
    );
    return rows.map(toStoredChunk);
  }

  /** Deletes the retired ingestions and (cascading) their chunks. */
  public async deleteRetired(): Promise<number> {
    const { rowCount } = await this.pool.query(`DELETE FROM corpus_ingestions WHERE status = 'retired'`);
    return rowCount ?? 0;
  }
}

export { toVectorLiteral, CorpusRepository };
export type { IngestionFingerprint, ActiveIngestion, EmbeddedChunk };
