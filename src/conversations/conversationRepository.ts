import { inject, injectable } from 'tsyringe';
import type { Pool } from 'pg';
import { SERVICES } from '@common/constants';

const MESSAGES_PER_TURN = 2;
/** The owner of the conversations the portal widget starts (see migrations/0006_conversation_owner.sql). */
const WIDGET_OWNER = 'widget';

/** One finished exchange of a conversation, both texts free of credentials. */
interface ConversationTurn {
  question: string;
  answer: string;
}

/** Storage of the conversations (see migrations/0004_conversations.sql). Texts must already be free of credentials. */
@injectable()
class ConversationRepository {
  public constructor(@inject(SERVICES.PG_POOL) private readonly pool: Pool) {}

  /** Starts a conversation with the given (server issued) id, owned by `owner`. */
  public async create(id: string, now: Date, owner: string = WIDGET_OWNER): Promise<void> {
    await this.pool.query('INSERT INTO conversations (id, created_at, last_activity_at, owner) VALUES ($1, $2, $2, $3)', [id, now, owner]);
  }

  /**
   * Marks the conversation as active now, when it exists, belongs to `owner` and its last activity is at most `ttlMs` ago.
   * @returns false for an unknown or expired conversation, or one of another owner (which stays untouched: it is the purge that
   * deletes an expired one)
   */
  public async resume(id: string, ttlMs: number, now: Date, owner: string = WIDGET_OWNER): Promise<boolean> {
    const result = await this.pool.query('UPDATE conversations SET last_activity_at = $2 WHERE id = $1 AND last_activity_at > $3 AND owner = $4', [
      id,
      now,
      new Date(now.getTime() - ttlMs),
      owner,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  /** The latest `limit` turns of the conversation, oldest first. */
  public async recentTurns(id: string, limit: number): Promise<ConversationTurn[]> {
    // a turn is two rows, written together; newest first, then put back in order
    const { rows } = await this.pool.query<{ messageId: string; role: 'user' | 'assistant'; content: string }>(
      'SELECT message_id AS "messageId", role, content FROM messages WHERE conversation_id = $1 ORDER BY id DESC LIMIT $2',
      [id, limit * MESSAGES_PER_TURN]
    );
    const turns = new Map<string, Partial<ConversationTurn>>();
    for (const row of rows.reverse()) {
      const turn = turns.get(row.messageId) ?? {};
      turn[row.role === 'user' ? 'question' : 'answer'] = row.content;
      turns.set(row.messageId, turn);
    }
    return [...turns.values()].filter((turn): turn is ConversationTurn => turn.question !== undefined && turn.answer !== undefined);
  }

  /** Stores a finished turn and marks the conversation as active at `now`, atomically. */
  public async appendTurn(id: string, messageId: string, turn: ConversationTurn, now: Date): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE conversations SET last_activity_at = $2 WHERE id = $1', [id, now]);
      await client.query(
        `INSERT INTO messages (conversation_id, message_id, role, content, created_at)
         VALUES ($1, $2, 'user', $3, $5), ($1, $2, 'assistant', $4, $5)`,
        [id, messageId, turn.question, turn.answer, now]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Deletes the conversations (and their messages) whose last activity is before `cutoff` and returns how many there were. */
  public async deleteInactiveBefore(cutoff: Date): Promise<number> {
    const result = await this.pool.query('DELETE FROM conversations WHERE last_activity_at < $1', [cutoff]);
    return result.rowCount ?? 0;
  }
}

export { ConversationRepository, WIDGET_OWNER };
export type { ConversationTurn };
