import type { Logger } from '@map-colonies/js-logger';
import { runner } from 'node-pg-migrate';
import { DatabaseError, type Pool, type PoolClient } from 'pg';

// ours, not the library default that every node-pg-migrate user of the database shares
const MIGRATIONS_ADVISORY_LOCK_ID = 727_463_001;
const MIGRATIONS_TABLE = 'pgmigrations';
// the library loads every file that is not a dotfile; anything but .sql (a README) would be loaded as a JS migration
const IGNORED_FILES_PATTERN = String.raw`\..*|.*(?<!\.sql)`;
const UNIQUE_VIOLATION = '23505';

interface MigrationsRunOptions {
  /** Directory of the `NNNN_name.sql` files, applied in numeric prefix order. */
  directory: string;
  /** The schema the migrations and their table land in. It is created when missing. */
  schema: string;
  logger?: Logger;
}

/**
 * Applies the pending migrations with node-pg-migrate, each in its own transaction, and returns the names of the applied ones
 * (file names without `.sql`). An advisory lock serializes concurrent runners. A pending migration that sorts before an applied
 * one is an error.
 * Migrations must never run `CREATE EXTENSION`: the application role usually can't, the vector extension is provisioned by the infra.
 */
async function runMigrations(pool: Pool, options: MigrationsRunOptions): Promise<string[]> {
  const { directory, schema, logger } = options;

  const client = await pool.connect();
  try {
    await createSchema(client, schema);

    const applied = await runner({
      dbClient: client,
      dir: directory,
      ignorePattern: IGNORED_FILES_PATTERN,
      direction: 'up',
      // public stays on the path for the vector type; migrations use unqualified names, so they land in the schema
      schema: [schema, 'public'],
      migrationsSchema: schema,
      migrationsTable: MIGRATIONS_TABLE,
      singleTransaction: false,
      checkOrder: true,
      advisoryLockMode: 'wait',
      lockValue: MIGRATIONS_ADVISORY_LOCK_ID,
      logger: {
        info: (msg) => logger?.info({ msg }),
        warn: (msg) => logger?.warn({ msg }),
        error: (msg) => logger?.error({ msg }),
      },
    });

    logger?.info({ msg: 'migrations are up to date', applied: applied.length });
    return applied.map((migration) => migration.name);
  } finally {
    // destroyed, not returned to the pool: the runner leaves a session-wide search_path, and after a failed migration an
    // aborted transaction still holding the advisory lock, for as long as node-pg-migrate sends no ROLLBACK on failure
    client.release(true);
  }
}

// not the library's createSchema, which also runs CREATE SCHEMA for public
async function createSchema(client: PoolClient, schema: string): Promise<void> {
  try {
    // the schema name is validated by the config schema (^[a-z_][a-z0-9_]*$), so quoting it is safe
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  } catch (error) {
    // IF NOT EXISTS is not race-safe: when another runner creates the schema at the same time, this one gets a unique violation
    if (!(error instanceof DatabaseError && error.code === UNIQUE_VIOLATION)) {
      throw error;
    }
  }
}

export { runMigrations, MIGRATIONS_ADVISORY_LOCK_ID };
export type { MigrationsRunOptions };
