import { jsLogger } from '@map-colonies/js-logger';
import type { Pool } from 'pg';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HealthManager } from '@src/health/models/healthManager';
import type { CorpusRepository } from '@src/corpus/corpusRepository';

describe('HealthManager', () => {
  const query = vi.fn();
  const getActive = vi.fn();
  let manager: HealthManager;
  const noCorpus = { version: null, chunks: 0 };

  beforeEach(async () => {
    query.mockReset();
    getActive.mockReset().mockResolvedValue(null);
    manager = new HealthManager(await jsLogger({ enabled: false }), { query } as unknown as Pool, { getActive } as unknown as CorpusRepository);
  });

  describe('getHealth', () => {
    it('should report ok when pgvector is available and installed', async () => {
      query.mockResolvedValue({ rows: [{ available: true, installed: true }] });

      await expect(manager.getHealth()).resolves.toEqual({
        status: 'ok',
        db: 'up',
        pgvector: { available: true, installed: true },
        corpus: noCorpus,
      });
    });

    it('should report degraded when pgvector is available but not installed', async () => {
      query.mockResolvedValue({ rows: [{ available: true, installed: false }] });

      await expect(manager.getHealth()).resolves.toEqual({
        status: 'degraded',
        db: 'up',
        pgvector: { available: true, installed: false },
        corpus: noCorpus,
      });
    });

    it('should report degraded when pgvector is not even available on the server', async () => {
      query.mockResolvedValue({ rows: [{ available: false, installed: false }] });

      await expect(manager.getHealth()).resolves.toEqual({
        status: 'degraded',
        db: 'up',
        pgvector: { available: false, installed: false },
        corpus: noCorpus,
      });
    });

    it('should report the version and chunk count of the active corpus', async () => {
      query.mockResolvedValue({ rows: [{ available: true, installed: true }] });
      getActive.mockResolvedValue({ corpusVersion: 'abc', chunkCount: 42 });

      await expect(manager.getHealth()).resolves.toEqual({
        status: 'ok',
        db: 'up',
        pgvector: { available: true, installed: true },
        corpus: { version: 'abc', chunks: 42 },
      });
    });

    it('should report no corpus when the corpus tables cannot be read', async () => {
      query.mockResolvedValue({ rows: [{ available: true, installed: false }] });
      getActive.mockRejectedValue(new Error('relation "corpus_ingestions" does not exist'));

      await expect(manager.getHealth()).resolves.toMatchObject({ status: 'degraded', corpus: noCorpus });
    });

    it('should report down, and not throw, when the database is unreachable', async () => {
      query.mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(manager.getHealth()).resolves.toEqual({
        status: 'down',
        db: 'down',
        pgvector: { available: false, installed: false },
        corpus: noCorpus,
      });
    });
  });

  describe('checkDbConnectivity', () => {
    it('should resolve when the database answers', async () => {
      query.mockResolvedValue({ rows: [{ '?column?': 1 }] });

      await expect(manager.checkDbConnectivity()).resolves.toBeUndefined();
    });

    it('should reject when the database is unreachable, so the readiness probe fails', async () => {
      query.mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(manager.checkDbConnectivity()).rejects.toThrow('ECONNREFUSED');
    });
  });
});
