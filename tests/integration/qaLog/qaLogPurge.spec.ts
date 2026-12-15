import { describe, beforeAll, afterAll, beforeEach, it, expect } from 'vitest';
import { jsLogger, type Logger } from '@map-colonies/js-logger';
import { getConfig, initConfig, type ConfigType } from '@common/config';
import { QaLogPurger } from '@src/qaLog/qaLogPurger';
import { QaLogRepository, type QaLogEntry } from '@src/qaLog/qaLogRepository';
import { createMigratedSchema, type TestSchema } from '../helpers/db';

const MS_PER_DAY = 86_400_000;
const POLL_MS = 25;
const WAIT_LIMIT_MS = 3000;

function entry(question: string, finishedAt: Date): QaLogEntry {
  return {
    conversationId: 'c',
    messageId: `m-${question}`,
    question,
    answer: 'a',
    outcome: 'answered',
    citations: [],
    askedAt: new Date(finishedAt.getTime() - 1000),
    finishedAt,
  };
}

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the purge');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

describe('qa log retention', function () {
  let schema: TestSchema;
  let logger: Logger;
  let repository: QaLogRepository;

  async function questions(): Promise<string[]> {
    const { rows } = await schema.pool.query<{ question: string }>('SELECT question FROM qa_log ORDER BY id');
    return rows.map((row) => row.question);
  }

  /** The service config with the retention and interval replaced. */
  function configWith(qaLog: { retentionDays: number; purgeIntervalMs: number }): ConfigType {
    const real = getConfig();
    return {
      get: (key: string): unknown =>
        key === 'services.qaLog.retentionDays'
          ? qaLog.retentionDays
          : key === 'services.qaLog.purgeIntervalMs'
            ? qaLog.purgeIntervalMs
            : (real.get as (key: string) => unknown)(key),
    } as unknown as ConfigType;
  }

  beforeAll(async function () {
    await initConfig(true);
    schema = await createMigratedSchema('qa_log_test');
    logger = await jsLogger({ enabled: false });
    repository = new QaLogRepository(schema.pool);
  });

  beforeEach(async function () {
    await schema.pool.query('DELETE FROM qa_log');
  });

  afterAll(async function () {
    await schema.drop();
  });

  it('should keep 30 days by default', function () {
    expect(getConfig().get('services.qaLog.retentionDays')).toBe(30);
    expect(getConfig().get('services.qaLog.purgeIntervalMs')).toBeGreaterThan(0);
  });

  it('should delete the rows older than the retention and keep the newer ones', async function () {
    const now = new Date();
    await repository.insert(entry('31 days old', new Date(now.getTime() - 31 * MS_PER_DAY)));
    await repository.insert(entry('29 days old', new Date(now.getTime() - 29 * MS_PER_DAY)));
    await repository.insert(entry('fresh', now));
    await repository.insert(entry('a year old', new Date(now.getTime() - 365 * MS_PER_DAY)));

    const deleted = await new QaLogPurger(logger, getConfig(), repository).purge(now);

    expect(deleted).toBe(2);
    await expect(questions()).resolves.toEqual(['29 days old', 'fresh']);
  });

  it('should follow the configured retention', async function () {
    const now = new Date();
    await repository.insert(entry('2 days old', new Date(now.getTime() - 2 * MS_PER_DAY)));
    await repository.insert(entry('half a day old', new Date(now.getTime() - MS_PER_DAY / 2)));

    await new QaLogPurger(logger, configWith({ retentionDays: 1, purgeIntervalMs: 1000 }), repository).purge(now);

    await expect(questions()).resolves.toEqual(['half a day old']);
  });

  it('should purge at startup and then periodically until stopped', async function () {
    const purger = new QaLogPurger(logger, configWith({ retentionDays: 30, purgeIntervalMs: 50 }), repository);
    const old = new Date(Date.now() - 40 * MS_PER_DAY);
    await repository.insert(entry('old at startup', old));

    purger.start();
    try {
      await waitFor(async () => (await questions()).length === 0);

      // a row that expires later is picked up by a later run
      await repository.insert(entry('expired later', old));
      await waitFor(async () => (await questions()).length === 0);
    } finally {
      purger.stop();
    }

    await repository.insert(entry('after stop', old));
    await new Promise((resolve) => setTimeout(resolve, 200));

    await expect(questions()).resolves.toEqual(['after stop']);
  });

  it('should restart rather than run a second loop when started twice, so one stop ends it', async function () {
    let runs = 0;
    const counting = {
      deleteFinishedBefore: async (): Promise<number> => {
        runs++;
        return Promise.resolve(0);
      },
    } as unknown as QaLogRepository;
    const purger = new QaLogPurger(logger, configWith({ retentionDays: 30, purgeIntervalMs: 20 }), counting);

    purger.start();
    purger.start();
    purger.stop();
    const afterStop = runs;
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(afterStop).toBe(2);
    expect(runs).toBe(afterStop);
  });

  it('should not throw when the purge fails, and report 0', async function () {
    const failing = {
      deleteFinishedBefore: async (): Promise<number> => {
        await Promise.resolve();
        throw new Error('db down');
      },
    } as unknown as QaLogRepository;

    await expect(new QaLogPurger(logger, getConfig(), failing).purge()).resolves.toBe(0);
  });
});
