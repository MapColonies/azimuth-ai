import { readFileSync } from 'node:fs';
import type { Logger } from '@map-colonies/js-logger';
import { Pool, type PoolConfig } from 'pg';
import type { DbConfig } from '@common/config';

/**
 * Builds the pg pool from the validated config.
 * The pool connects lazily, so creating it does not require a reachable database.
 */
function createPool(dbConfig: DbConfig, logger?: Logger): Pool {
  const poolConfig: PoolConfig = {
    host: dbConfig.host,
    port: dbConfig.port,
    database: dbConfig.database,
    user: dbConfig.user,
    password: dbConfig.password,
    max: dbConfig.maxConnections,
    connectionTimeoutMillis: dbConfig.connectionTimeoutMs,
    // the schema is validated against ^[a-z_][a-z0-9_]*$; the vector extension is installed in public, so keep it on the path
    options: `-c search_path=${dbConfig.schema},public`,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the pg option name
    application_name: 'azimuth-ai',
  };

  if (dbConfig.ssl.enabled) {
    poolConfig.ssl = {
      rejectUnauthorized: dbConfig.ssl.rejectUnauthorized,
      ...(dbConfig.ssl.caPath !== undefined ? { ca: readFileSync(dbConfig.ssl.caPath, 'utf-8') } : {}),
    };
  }

  const pool = new Pool(poolConfig);
  // an idle client erroring (e.g. the server restarting) must not crash the process
  pool.on('error', (error) => {
    logger?.error({ msg: 'unexpected error on an idle database client', err: error });
  });
  return pool;
}

export { createPool };
