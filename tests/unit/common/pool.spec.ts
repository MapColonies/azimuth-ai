import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbConfig } from '@common/config';
import { createPool } from '@common/db/pool';

const dbConfig: DbConfig = {
  host: 'db.example.internal',
  port: 5432,
  database: 'azimuth',
  user: 'azimuth',
  password: 'secret',
  schema: 'engine',
  ssl: { enabled: false, rejectUnauthorized: true },
  migrationsPath: './migrations',
  runMigrations: true,
  connectionTimeoutMs: 1234,
  maxConnections: 3,
};

describe('createPool', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'azimuth-pool-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('should map the config to the pool options without connecting', async () => {
    const pool = createPool(dbConfig);

    expect(pool.options).toMatchObject({
      host: 'db.example.internal',
      port: 5432,
      database: 'azimuth',
      user: 'azimuth',
      max: 3,
      connectionTimeoutMillis: 1234,
      options: '-c search_path=engine,public',
    });
    expect(pool.options.ssl).toBeUndefined();
    expect(pool.totalCount).toBe(0);

    await pool.end();
  });

  it('should enable TLS with the given CA when ssl is enabled', async () => {
    const caPath = path.join(directory, 'ca.crt');
    await writeFile(caPath, 'CA CONTENT');

    const pool = createPool({ ...dbConfig, ssl: { enabled: true, rejectUnauthorized: false, caPath } });

    expect(pool.options.ssl).toEqual({ rejectUnauthorized: false, ca: 'CA CONTENT' });

    await pool.end();
  });
});
