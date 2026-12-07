import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { describe, beforeAll, afterAll, afterEach, beforeEach, it, expect } from 'vitest';
import type { Pool } from 'pg';
import { initConfig } from '@common/config';
import { runMigrations } from '@common/db/migrations';
import { createTestPool, NO_EXTENSION_DATABASE } from '../helpers/db';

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
    const { rows } = await pool.query<{ name: string }>(`SELECT name FROM "${schema}".schema_migrations ORDER BY name`);
    return rows.map((row) => row.name);
  }

  describe('Happy Path', function () {
    it('should apply the shipped migrations once, into the configured schema, and be a no-op the second time', async function () {
      // whatever migrations the repo ships, in name order
      const shipped = (await readdir(path.resolve('migrations'))).filter((name) => name.endsWith('.sql')).sort();
      const first = await runMigrations(pool, { directory: path.resolve('migrations'), schema });
      const second = await runMigrations(pool, { directory: path.resolve('migrations'), schema });

      expect(shipped.slice(0, 5)).toEqual(['0001_baseline.sql', '0002_corpus.sql', '0003_qa_log.sql', '0004_conversations.sql', '0005_budget.sql']);
      expect(first).toEqual(shipped);
      expect(second).toEqual([]);
      await expect(appliedNames()).resolves.toEqual(shipped);

      const { rows } = await pool.query<{ table: string }>(
        `SELECT table_name AS "table" FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'corpus_%' ORDER BY 1`,
        [schema]
      );

      expect(rows.map((row) => row.table)).toEqual(['corpus_chunks', 'corpus_ingestions']);
    });

    it('should apply pending migrations in order and only the new ones on a later run', async function () {
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int);`);
      await runMigrations(pool, { directory, schema });
      await writeFile(path.join(directory, '0002_b.sql'), `CREATE TABLE "${schema}".b (id int);`);

      const applied = await runMigrations(pool, { directory, schema });

      expect(applied).toEqual(['0002_b.sql']);
      await expect(appliedNames()).resolves.toEqual(['0001_a.sql', '0002_b.sql']);
    });

    it('should serialize concurrent runners', async function () {
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int);`);

      const results = await Promise.all([runMigrations(pool, { directory, schema }), runMigrations(pool, { directory, schema })]);

      expect(results.flat()).toEqual(['0001_a.sql']);
    });
  });

  describe('Bad Path', function () {
    it('should fail clearly when the pgvector extension is not installed in the database', async function () {
      const noExtensionPool = createTestPool({ database: NO_EXTENSION_DATABASE });
      try {
        await expect(runMigrations(noExtensionPool, { directory: path.resolve('migrations'), schema })).rejects.toThrow(
          /0001_baseline\.sql failed: the pgvector extension is available but not installed in database "azimuth_noext"/
        );
      } finally {
        await noExtensionPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await noExtensionPool.end();
      }
    });

    it('should reject a migration that was edited after it was applied', async function () {
      const file = path.join(directory, '0001_a.sql');
      await writeFile(file, `CREATE TABLE "${schema}".a (id int);`);
      await runMigrations(pool, { directory, schema });
      await writeFile(file, `CREATE TABLE "${schema}".a (id int, extra int);`);

      await expect(runMigrations(pool, { directory, schema })).rejects.toThrow('0001_a.sql was modified after it was applied');
    });

    it('should roll a failing migration back and not record it', async function () {
      await writeFile(path.join(directory, '0001_a.sql'), `CREATE TABLE "${schema}".a (id int);`);
      await writeFile(path.join(directory, '0002_broken.sql'), `CREATE TABLE "${schema}".b (id int); SELECT * FROM "${schema}".does_not_exist;`);

      await expect(runMigrations(pool, { directory, schema })).rejects.toThrow('0002_broken.sql failed');

      await expect(appliedNames()).resolves.toEqual(['0001_a.sql']);

      const { rows } = await pool.query(`SELECT to_regclass('"${schema}".b') AS b`);

      expect(rows[0]).toEqual({ b: null });
    });
  });
});
