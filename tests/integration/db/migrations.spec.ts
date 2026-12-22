import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { describe, beforeAll, afterAll, afterEach, beforeEach, it, expect } from 'vitest';
import type { Pool } from 'pg';
import { initConfig } from '@common/config';
import { MIGRATIONS_ADVISORY_LOCK_ID, runMigrations } from '@common/db/migrations';
import { createTestPool, NO_EXTENSION_DATABASE } from '../helpers/db';

const CONCURRENT_RUNNERS = 5;
const LOCK_HOLD_MS = 300;

describe('migrations', function () {
  let pool: Pool;
  let directory: string;
  let schema: string;

  beforeAll(async function () {
    await initConfig(true);
    pool = createTestPool();
  });

  beforeEach(async function () {
    // every test migrates its own throwaway schema, so tests never see each other's state
    schema = `migrations_test_${randomBytes(4).toString('hex')}`;
    directory = await mkdtemp(path.join(tmpdir(), 'azimuth-migrations-'));
  });

  afterEach(async function () {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await rm(directory, { recursive: true, force: true });
  });

  afterAll(async function () {
    await pool.end();
  });

  async function appliedNames(): Promise<string[]> {
    const { rows } = await pool.query<{ name: string }>(`SELECT name FROM "${schema}".pgmigrations ORDER BY name`);
    return rows.map((row) => row.name);
  }

  describe('Happy Path', function () {
    it('should apply the shipped migrations once, into the configured schema, and be a no-op the second time', async function () {
      // whatever migrations the repo ships, in name order, recorded without the extension
      const shipped = (await readdir(path.resolve('migrations')))
        .filter((name) => name.endsWith('.sql'))
        .sort()
        .map((name) => path.basename(name, '.sql'));
      const first = await runMigrations(pool, { directory: path.resolve('migrations'), schema });
      const second = await runMigrations(pool, { directory: path.resolve('migrations'), schema });

      expect(shipped.slice(0, 5)).toEqual(['0001_baseline', '0002_corpus', '0003_qa_log', '0004_conversations', '0005_budget']);
      expect(first).toEqual(shipped);
      expect(second).toEqual([]);
      await expect(appliedNames()).resolves.toEqual(shipped);

      const { rows } = await pool.query<{ table: string }>(
        `SELECT table_name AS "table" FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'corpus_%' ORDER BY 1`,
        [schema]
      );

      expect(rows.map((row) => row.table)).toEqual(['corpus_chunks', 'corpus_ingestions']);
    });

    it('should apply pending migrations in order, only the new ones on a later run, and ignore files that are not sql', async function () {
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int);`);
      await writeFile(path.join(directory, 'README.md'), 'not a migration');
      await runMigrations(pool, { directory, schema });
      await writeFile(path.join(directory, '0002_b.sql'), `CREATE TABLE "${schema}".b (id int);`);

      const applied = await runMigrations(pool, { directory, schema });

      expect(applied).toEqual(['0002_b']);
      await expect(appliedNames()).resolves.toEqual(['0001_a', '0002_b']);
    });

    it('should serialize concurrent runners, which all create the missing schema at once', async function () {
      // slow enough that the other runners reach the lock while the first one holds it
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int); SELECT pg_sleep(0.2);`);
      // connected beforehand, so the runners send their CREATE SCHEMA at the same moment
      const warm = await Promise.all(Array.from({ length: CONCURRENT_RUNNERS }, async () => pool.connect()));
      warm.forEach((client) => client.release());
      const runners = Array.from({ length: CONCURRENT_RUNNERS }, async () => runMigrations(pool, { directory, schema }));

      const results = await Promise.all(runners);

      expect(results.flat()).toEqual(['0001_a']);
    });

    it('should wait for the lock instead of failing when another runner holds it', async function () {
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int);`);
      const holder = await pool.connect();
      try {
        await holder.query('SELECT pg_advisory_lock($1)', [MIGRATIONS_ADVISORY_LOCK_ID]);
        let settled = false;
        const run = runMigrations(pool, { directory, schema });
        void run.then(
          () => (settled = true),
          () => (settled = true)
        );
        await setTimeout(LOCK_HOLD_MS);

        expect(settled).toBe(false);

        await holder.query('SELECT pg_advisory_unlock($1)', [MIGRATIONS_ADVISORY_LOCK_ID]);

        await expect(run).resolves.toEqual(['0001_a']);
      } finally {
        holder.release(true);
      }
    });
  });

  describe('Bad Path', function () {
    it('should fail clearly when the pgvector extension is not installed in the database', async function () {
      const noExtensionPool = createTestPool({ database: NO_EXTENSION_DATABASE });
      try {
        await expect(runMigrations(noExtensionPool, { directory: path.resolve('migrations'), schema })).rejects.toThrow(
          'the pgvector extension is available but not installed in database "azimuth_noext"'
        );
      } finally {
        await noExtensionPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await noExtensionPool.end();
      }
    });

    it('should refuse a migration added before an applied one', async function () {
      await writeFile(path.join(directory, '0002_b.sql'), `CREATE TABLE "${schema}".b (id int);`);
      await runMigrations(pool, { directory, schema });
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int);`);

      await expect(runMigrations(pool, { directory, schema })).rejects.toThrow('Not run migration 0001_a is preceding already run migration 0002_b');

      const { rows } = await pool.query(`SELECT to_regclass('"${schema}".a') AS a`);

      expect(rows[0]).toEqual({ a: null });
    });

    it('should roll a failing migration back and not record it', async function () {
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int);`);
      await writeFile(path.join(directory, '0002_broken.sql'), `CREATE TABLE "${schema}".b (id int); SELECT * FROM "${schema}".does_not_exist;`);

      await expect(runMigrations(pool, { directory, schema })).rejects.toThrow(`relation "${schema}.does_not_exist" does not exist`);

      await expect(appliedNames()).resolves.toEqual(['0001_a']);

      const { rows } = await pool.query(`SELECT to_regclass('"${schema}".b') AS b`);

      expect(rows[0]).toEqual({ b: null });
    });

    it('should release the lock after a failed migration, so the next run, from any replica, succeeds', async function () {
      const file = path.join(directory, '0001_a.sql');
      await writeFile(file, `SELECT * FROM "${schema}".does_not_exist;`);

      await expect(runMigrations(pool, { directory, schema })).rejects.toThrow('does not exist');

      await writeFile(file, `CREATE TABLE "${schema}".a (id int);`);

      // another replica would wait forever on a lock still held by the failed session
      const otherReplicaPool = createTestPool();
      try {
        await expect(runMigrations(otherReplicaPool, { directory, schema })).resolves.toEqual(['0001_a']);
      } finally {
        await otherReplicaPool.end();
      }

      // and this pool must not hand out the failed session again
      await expect(runMigrations(pool, { directory, schema })).resolves.toEqual([]);
    });
  });
});
