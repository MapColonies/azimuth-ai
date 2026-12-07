import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@map-colonies/js-logger';
import type { Pool, PoolClient } from 'pg';

const MIGRATION_FILE_PATTERN = /^\d+[_-].+\.sql$/;
// arbitrary constant shared by every replica, so only one of them migrates at a time
const MIGRATIONS_ADVISORY_LOCK_ID = 727_463_001;
const MIGRATIONS_TABLE = 'schema_migrations';

interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

interface MigrationsRunOptions {
  /** Directory of the `NNNN_name.sql` files, applied in file name order. */
  directory: string;
  /** The schema to keep the migrations table in. It is created when missing. */
  schema: string;
  logger?: Logger;
}

/**
 * Reads the migrations of a directory, sorted by file name.
 * Migrations must never run `CREATE EXTENSION`: the application role usually can't, the vector extension is provisioned by the infra.
 */
async function loadMigrations(directory: string): Promise<Migration[]> {
  const files = (await readdir(directory)).filter((file) => MIGRATION_FILE_PATTERN.test(file)).sort();
  return Promise.all(
    files.map(async (name) => {
      const sql = await readFile(path.join(directory, name), 'utf-8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    })
  );
}

/**
 * Applies the pending migrations, each in its own transaction, and returns the names of the applied ones.
 * An advisory lock serializes concurrent runners. A migration that changed after being applied is an error.
 */
async function runMigrations(pool: Pool, options: MigrationsRunOptions): Promise<string[]> {
  const { directory, schema, logger } = options;
  const migrations = await loadMigrations(directory);

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATIONS_ADVISORY_LOCK_ID]);
    try {
      return await applyPending(client, migrations, schema, logger);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATIONS_ADVISORY_LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

async function applyPending(client: PoolClient, migrations: Migration[], schema: string, logger?: Logger): Promise<string[]> {
  // the schema name is validated by the config schema (^[a-z_][a-z0-9_]*$), so quoting it is safe
  await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await client.query(
    `CREATE TABLE IF NOT EXISTS "${schema}"."${MIGRATIONS_TABLE}" (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`
  );

  const { rows } = await client.query<{ name: string; checksum: string }>(`SELECT name, checksum FROM "${schema}"."${MIGRATIONS_TABLE}"`);
  const applied = new Map(rows.map((row) => [row.name, row.checksum]));

  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    const appliedChecksum = applied.get(migration.name);
    if (appliedChecksum !== undefined) {
      if (appliedChecksum !== migration.checksum) {
        throw new Error(`migration ${migration.name} was modified after it was applied; add a new migration instead of editing it`);
      }
      continue;
    }

    logger?.info({ msg: 'applying migration', migration: migration.name });
    try {
      await client.query('BEGIN');
      // migrations use unqualified names: they land in the configured schema, and the vector type still resolves from public
      await client.query(`SET LOCAL search_path TO "${schema}", public`);
      await client.query(migration.sql);
      await client.query(`INSERT INTO "${schema}"."${MIGRATIONS_TABLE}" (name, checksum) VALUES ($1, $2)`, [migration.name, migration.checksum]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`migration ${migration.name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    newlyApplied.push(migration.name);
  }

  logger?.info({ msg: 'migrations are up to date', applied: newlyApplied.length, total: migrations.length });
  return newlyApplied;
}

export { loadMigrations, runMigrations };
export type { Migration, MigrationsRunOptions };
