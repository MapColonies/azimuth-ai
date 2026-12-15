import { inject, injectable } from 'tsyringe';
import type { Pool } from 'pg';
import { SERVICES } from '@common/constants';
import { toVectorLiteral } from '@src/corpus/corpusRepository';
import type { ChunkKind } from '@src/corpus/chunking/chunker';
import type { KeywordIndex, ScoredChunk, SearchOptions, VectorIndex } from './indexes';

interface ChunkRow {
  id: string;
  path: string;
  anchor: string | null;
  title: string;
  section: string | null;
  kind: ChunkKind;
  ordinal: number;
  content: string;
  score: number;
}

const CHUNK_COLUMNS = 'id, path, anchor, title, section, kind, ordinal, content';

function toScoredChunk(row: ChunkRow): ScoredChunk {
  return {
    chunk: {
      id: Number(row.id),
      path: row.path,
      anchor: row.anchor ?? undefined,
      title: row.title,
      section: row.section ?? undefined,
      kind: row.kind,
      ordinal: row.ordinal,
      content: row.content,
    },
    score: Number(row.score),
  };
}

/** Exact cosine search with pgvector (the corpus is small, an index-less scan of one ingestion takes milliseconds). */
@injectable()
class PgVectorIndex implements VectorIndex {
  public constructor(@inject(SERVICES.PG_POOL) private readonly pool: Pool) {}

  public async search(ingestionId: number, embedding: readonly number[], limit: number, options: SearchOptions = {}): Promise<ScoredChunk[]> {
    const { rows } = await this.pool.query<ChunkRow>(
      `SELECT ${CHUNK_COLUMNS}, 1 - (embedding <=> $2::vector) AS score
         FROM corpus_chunks WHERE ingestion_id = $1 AND kind <> ALL($4::text[])
        ORDER BY embedding <=> $2::vector, id
        LIMIT $3`,
      [ingestionId, toVectorLiteral(embedding), limit, [...(options.excludeKinds ?? [])]]
    );
    return rows.map(toScoredChunk);
  }
}

// question words and glue that would only dilute the keyword match; API words such as "get" or "post" are kept on purpose
const STOP_WORDS = new Set(
  (
    'a an and are as at be been but by can could did do does doing for from had has have how i if in into is it its me my no not of on ' +
    'or our please should so than that the their them then there these they this those to was we were what when where which while who ' +
    'why will with would you your'
  ).split(' ')
);
const WORD_PATTERN = /[\p{L}\p{N}_][\p{L}\p{N}_-]*/gu;

/**
 * Turns a natural question into an OR query for `websearch_to_tsquery`: its distinct significant words joined with `or`. A plain
 * question would otherwise require every word (including "how", "do", "I") to appear in the same chunk.
 */
function toKeywordQuery(question: string): string {
  const words = (question.toLowerCase().match(WORD_PATTERN) ?? [])
    .map((word) => word.replace(/-+$/, ''))
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
  return [...new Set(words)].join(' or ');
}

/** Postgres full text search with the 'simple' configuration (no stemming, no stop words), ranked by cover density. */
@injectable()
class PgKeywordIndex implements KeywordIndex {
  public constructor(@inject(SERVICES.PG_POOL) private readonly pool: Pool) {}

  public async search(ingestionId: number, query: string, limit: number, options: SearchOptions = {}): Promise<ScoredChunk[]> {
    const keywordQuery = toKeywordQuery(query);
    if (keywordQuery === '') {
      return [];
    }
    const { rows } = await this.pool.query<ChunkRow>(
      `SELECT ${CHUNK_COLUMNS}, ts_rank_cd(tsv, query) AS score
         FROM corpus_chunks, websearch_to_tsquery('simple', $2) AS query
        WHERE ingestion_id = $1 AND tsv @@ query AND kind <> ALL($4::text[])
        ORDER BY score DESC, id
        LIMIT $3`,
      [ingestionId, keywordQuery, limit, [...(options.excludeKinds ?? [])]]
    );
    return rows.map(toScoredChunk);
  }
}

export { PgVectorIndex, toKeywordQuery, PgKeywordIndex };
