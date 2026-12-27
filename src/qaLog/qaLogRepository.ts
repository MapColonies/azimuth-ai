import { inject, injectable } from 'tsyringe';
import type { Pool } from 'pg';
import { SERVICES } from '@common/constants';
import type { Source } from '@src/retrieval/sources';

type QaLogOutcome = 'answered' | 'not_covered' | 'refused' | 'handoff' | 'error' | 'aborted';

/** One finished question. `question` and `answer` must already be free of credentials. */
interface QaLogEntry {
  conversationId: string;
  messageId: string;
  question: string;
  answer: string;
  outcome: QaLogOutcome;
  citations: Source[];
  corpusVersion?: string;
  promptVersion?: string;
  /** the English query the search used, when the message was rewritten (a follow-up or a non-English question) */
  searchQuery?: string;
  rewritePromptVersion?: string;
  model?: string;
  askedAt: Date;
  finishedAt: Date;
}

/** Storage of the grading log (see migrations/0003_qa_log.sql). */
@injectable()
class QaLogRepository {
  public constructor(@inject(SERVICES.PG_POOL) private readonly pool: Pool) {}

  public async insert(entry: QaLogEntry): Promise<void> {
    await this.pool.query(
      `INSERT INTO qa_log (conversation_id, message_id, question, answer, outcome, citations, corpus_version, prompt_version, model, asked_at, finished_at, search_query, rewrite_prompt_version)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)`,
      [
        entry.conversationId,
        entry.messageId,
        entry.question,
        entry.answer,
        entry.outcome,
        JSON.stringify(entry.citations),
        entry.corpusVersion ?? null,
        entry.promptVersion ?? null,
        entry.model ?? null,
        entry.askedAt,
        entry.finishedAt,
        entry.searchQuery ?? null,
        entry.rewritePromptVersion ?? null,
      ]
    );
  }

  /** Deletes the rows finished before `cutoff` and returns how many there were. */
  public async deleteFinishedBefore(cutoff: Date): Promise<number> {
    const result = await this.pool.query('DELETE FROM qa_log WHERE finished_at < $1', [cutoff]);
    return result.rowCount ?? 0;
  }
}

export { QaLogRepository };
export type { QaLogEntry, QaLogOutcome };
