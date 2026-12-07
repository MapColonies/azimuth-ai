import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadMigrations } from '@common/db/migrations';

describe('loadMigrations', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'azimuth-migrations-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('should return the sql files sorted by name and ignore everything else', async () => {
    await writeFile(path.join(directory, '0002_second.sql'), 'SELECT 2;');
    await writeFile(path.join(directory, '0001_first.sql'), 'SELECT 1;');
    await writeFile(path.join(directory, 'README.md'), 'not a migration');
    await writeFile(path.join(directory, 'draft.sql'), 'no numeric prefix');

    const migrations = await loadMigrations(directory);

    expect(migrations.map((migration) => migration.name)).toEqual(['0001_first.sql', '0002_second.sql']);
    expect(migrations[0]?.sql).toBe('SELECT 1;');
  });

  it('should give a different checksum to different content', async () => {
    await writeFile(path.join(directory, '0001_a.sql'), 'SELECT 1;');
    await writeFile(path.join(directory, '0002_b.sql'), 'SELECT 2;');

    const [first, second] = await loadMigrations(directory);

    expect(first?.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(first?.checksum).not.toBe(second?.checksum);
  });

  it('should fail when the directory does not exist', async () => {
    await expect(loadMigrations(path.join(directory, 'missing'))).rejects.toThrow('ENOENT');
  });

  it('should ship migrations that never create an extension', async () => {
    const migrations = await loadMigrations(path.resolve('migrations'));

    expect(migrations.length).toBeGreaterThan(0);

    for (const migration of migrations) {
      // comments and error message texts are allowed to mention it, statements are not
      const statements = migration.sql.replace(/--.*$/gm, '').replace(/'[^']*'/g, "''");

      expect(statements).not.toMatch(/CREATE\s+EXTENSION/i);
    }
  });
});
