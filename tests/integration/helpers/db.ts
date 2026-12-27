import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Pool } from 'pg';
import { createPool } from '@common/db/pool';
import { getConfig } from '@common/config';
import { runMigrations } from '@common/db/migrations';

/**
 * A pool on the integration tests database (docker compose up -d). `database` can point to another database of the same server,
 * `schema` to a schema of its own (the pool's search_path).
 */
function createTestPool(overrides: { database?: string; schema?: string } = {}): ReturnType<typeof createPool> {
  return createPool({ ...getConfig().get('services.db'), ...overrides });
}

/** The compose stack has a database without the vector extension, see docker/postgres-init/01-azimuth.sh. */
const NO_EXTENSION_DATABASE = 'azimuth_noext';

const SCHEMA_SUFFIX_BYTES = 4;

interface TestSchema {
  schema: string;
  /** A pool whose search_path is the schema, with the shipped migrations applied. */
  pool: Pool;
  drop: () => Promise<void>;
}

/** A throwaway, migrated schema, so test files never see each other's corpus. */
async function createMigratedSchema(prefix: string): Promise<TestSchema> {
  const schema = `${prefix}_${randomBytes(SCHEMA_SUFFIX_BYTES).toString('hex')}`;
  const pool = createTestPool({ schema });
  await runMigrations(pool, { directory: path.resolve('migrations'), schema });
  return {
    schema,
    pool,
    drop: async (): Promise<void> => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    },
  };
}

export { createTestPool, NO_EXTENSION_DATABASE, createMigratedSchema };
export type { TestSchema };
