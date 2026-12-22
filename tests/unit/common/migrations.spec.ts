import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('shipped migrations', () => {
  it('should never create an extension', async () => {
    const directory = path.resolve('migrations');
    const files = (await readdir(directory)).filter((file) => file.endsWith('.sql'));

    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const sql = await readFile(path.join(directory, file), 'utf-8');
      // comments and error message texts are allowed to mention it, statements are not
      const statements = sql.replace(/--.*$/gm, '').replace(/'[^']*'/g, "''");

      expect(statements).not.toMatch(/CREATE\s+EXTENSION/i);
    }
  });
});
