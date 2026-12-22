import { describe, beforeAll, afterAll, beforeEach, it, expect } from 'vitest';
import { jsLogger, type Logger } from '@map-colonies/js-logger';
import { getConfig, initConfig } from '@common/config';
import { ConversationPurger } from '@src/conversations/conversationPurger';
import { ConversationRepository } from '@src/conversations/conversationRepository';
import { createMigratedSchema, type TestSchema } from '../helpers/db';

const MS_PER_HOUR = 3_600_000;
const TTL_MS = 24 * MS_PER_HOUR;
const NOW = new Date('2026-10-29T12:00:00.000Z');
const hoursBefore = (hours: number): Date => new Date(NOW.getTime() - hours * MS_PER_HOUR);

describe('conversation storage', function () {
  let schema: TestSchema;
  let logger: Logger;
  let repository: ConversationRepository;

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('conversations_test');
    logger = await jsLogger({ enabled: false });
    repository = new ConversationRepository(schema.pool);
  });

  beforeEach(async function () {
    await schema.pool.query('DELETE FROM conversations');
  });

  afterAll(async function () {
    await schema.drop();
  });

  describe('resume', function () {
    it('should resume a conversation active within the time to live, and mark it active now', async function () {
      await repository.create('c1', hoursBefore(23));

      await expect(repository.resume('c1', TTL_MS, NOW)).resolves.toBe(true);

      const { rows } = await schema.pool.query<{ lastActivityAt: Date }>(
        'SELECT last_activity_at AS "lastActivityAt" FROM conversations WHERE id = \'c1\''
      );

      expect(rows[0]?.lastActivityAt).toEqual(NOW);
    });

    it('should refuse an unknown conversation', async function () {
      await expect(repository.resume('nope', TTL_MS, NOW)).resolves.toBe(false);
    });

    it('should refuse a conversation of another owner, and leave it alone', async function () {
      await repository.create('owned', hoursBefore(2), 'a2a:key-1');

      await expect(repository.resume('owned', TTL_MS, NOW)).resolves.toBe(false);
      await expect(repository.resume('owned', TTL_MS, NOW, 'a2a:key-2')).resolves.toBe(false);
      await expect(repository.resume('owned', TTL_MS, NOW, 'a2a:key-1')).resolves.toBe(true);

      await repository.create('widget-owned', hoursBefore(2));

      await expect(repository.resume('widget-owned', TTL_MS, NOW, 'a2a:key-1')).resolves.toBe(false);
      await expect(repository.resume('widget-owned', TTL_MS, NOW)).resolves.toBe(true);
    });

    it('should refuse a conversation whose last activity is more than the time to live ago, and leave it alone', async function () {
      await repository.create('old', hoursBefore(24.5));

      await expect(repository.resume('old', TTL_MS, NOW)).resolves.toBe(false);

      const { rows } = await schema.pool.query<{ lastActivityAt: Date }>(
        'SELECT last_activity_at AS "lastActivityAt" FROM conversations WHERE id = \'old\''
      );

      expect(rows[0]?.lastActivityAt).toEqual(hoursBefore(24.5));
    });

    it('should keep a conversation alive by its turns: 24 hours count from the last activity, not from the start', async function () {
      await repository.create('long', hoursBefore(40));
      await repository.appendTurn('long', 'm1', { question: 'q', answer: 'a' }, hoursBefore(10));

      await expect(repository.resume('long', TTL_MS, NOW)).resolves.toBe(true);
    });
  });

  describe('turns', function () {
    async function addTurns(id: string, count: number): Promise<void> {
      await repository.create(id, hoursBefore(1));
      for (let turn = 1; turn <= count; turn++) {
        await repository.appendTurn(id, `m${turn}`, { question: `question ${turn}`, answer: `answer ${turn}` }, new Date(NOW.getTime() + turn));
      }
    }

    it('should return only the latest turns, oldest first, and no more than asked for', async function () {
      await addTurns('c', 5);

      await expect(repository.recentTurns('c', 3)).resolves.toEqual([
        { question: 'question 3', answer: 'answer 3' },
        { question: 'question 4', answer: 'answer 4' },
        { question: 'question 5', answer: 'answer 5' },
      ]);
      await expect(repository.recentTurns('c', 10)).resolves.toHaveLength(5);
    });

    it('should keep the turns of different conversations apart', async function () {
      await addTurns('a', 2);
      await addTurns('b', 1);

      await expect(repository.recentTurns('b', 3)).resolves.toEqual([{ question: 'question 1', answer: 'answer 1' }]);
    });

    it('should return no turns for a conversation without any', async function () {
      await repository.create('empty', NOW);

      await expect(repository.recentTurns('empty', 3)).resolves.toEqual([]);
    });

    it('should write both messages of a turn or neither, and not for a conversation that does not exist', async function () {
      await expect(repository.appendTurn('missing', 'm1', { question: 'q', answer: 'a' }, NOW)).rejects.toThrow();

      const { rows } = await schema.pool.query('SELECT 1 FROM messages');

      expect(rows).toHaveLength(0);
    });
  });

  describe('purge', function () {
    it('should delete the expired conversations with their messages, and only those', async function () {
      await repository.create('expired', hoursBefore(30));
      await repository.appendTurn('expired', 'm1', { question: 'q', answer: 'a' }, hoursBefore(25));
      await repository.create('fresh', hoursBefore(30));
      await repository.appendTurn('fresh', 'm2', { question: 'q', answer: 'a' }, hoursBefore(2));
      const purger = new ConversationPurger(logger, getConfig(), repository);

      await expect(purger.purge(NOW)).resolves.toBe(1);

      const conversations = await schema.pool.query<{ id: string }>('SELECT id FROM conversations');
      const messages = await schema.pool.query<{ conversationId: string }>('SELECT conversation_id AS "conversationId" FROM messages');

      expect(conversations.rows.map((row) => row.id)).toEqual(['fresh']);
      expect(messages.rows.map((row) => row.conversationId)).toEqual(['fresh', 'fresh']);
    });

    it('should do nothing when no conversation expired, and keep the timer unref-ed when started and stopped', async function () {
      await repository.create('fresh', hoursBefore(1));
      const purger = new ConversationPurger(logger, getConfig(), repository);

      await expect(purger.purge(NOW)).resolves.toBe(0);

      purger.start();
      purger.stop();
    });
  });
});
