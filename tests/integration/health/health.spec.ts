import { jsLogger } from '@map-colonies/js-logger';
import { describe, beforeAll, afterAll, it, expect } from 'vitest';
import { trace } from '@opentelemetry/api';
import httpStatusCodes from 'http-status-codes';
import type { Application } from 'express';
import type { Pool } from 'pg';
import { createRequestSender, type RequestSender } from '@map-colonies/openapi-supertest';
import type { paths, operations } from '@openapi';
import { getApp } from '@src/app';
import { SERVICES } from '@common/constants';
import { getConfig, initConfig } from '@common/config';
import { createPool } from '@common/db/pool';
import { HealthManager } from '@src/health/models/healthManager';
import { createTestPool, NO_EXTENSION_DATABASE } from '../helpers/db';

async function buildApp(pool: Pool): Promise<{ app: Application; sender: RequestSender<paths, operations>; manager: HealthManager }> {
  const [app, container] = await getApp({
    override: [
      { token: SERVICES.LOGGER, provider: { useValue: await jsLogger({ enabled: false }) } },
      { token: SERVICES.TRACER, provider: { useValue: trace.getTracer('testTracer') } },
      { token: SERVICES.PG_POOL, provider: { useValue: pool } },
    ],
    useChild: true,
  });
  return { app, sender: await createRequestSender<paths, operations>('openapi3.yaml', app), manager: container.resolve(HealthManager) };
}

describe('health', function () {
  const pools: Pool[] = [];

  beforeAll(async function () {
    await initConfig(true);
  });

  afterAll(async function () {
    await Promise.all(pools.map(async (pool) => pool.end()));
  });

  function track(pool: Pool): Pool {
    pools.push(pool);
    return pool;
  }

  describe('Happy Path', function () {
    it('should report the database up and pgvector available and installed', async function () {
      const { sender } = await buildApp(track(createTestPool()));

      const response = await sender.getHealth();

      expect(response.status).toBe(httpStatusCodes.OK);
      // the corpus part depends on what was ingested into this database; the chat tests cover it
      expect(response.body).toMatchObject({ status: 'ok', db: 'up', pgvector: { available: true, installed: true } });
      expect(response).toSatisfyApiSpec();
    });

    it('should pass the readiness connectivity check', async function () {
      const { manager } = await buildApp(track(createTestPool()));

      await expect(manager.checkDbConnectivity()).resolves.toBeUndefined();
    });
  });

  describe('Bad Path', function () {
    it('should report pgvector as available but not installed for a database without the extension', async function () {
      const { sender } = await buildApp(track(createTestPool({ database: NO_EXTENSION_DATABASE })));

      const response = await sender.getHealth();

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.body).toEqual({
        status: 'degraded',
        db: 'up',
        pgvector: { available: true, installed: false },
        corpus: { version: null, chunks: 0 },
      });
      expect(response).toSatisfyApiSpec();
    });
  });

  describe('Sad Path', function () {
    it('should answer 503 with db down when the database is unreachable', async function () {
      // nothing listens on port 1
      const { sender, manager } = await buildApp(track(createPool({ ...getConfig().get('services.db'), port: 1, connectionTimeoutMs: 1000 })));

      const response = await sender.getHealth();

      expect(response.status).toBe(httpStatusCodes.SERVICE_UNAVAILABLE);
      expect(response.body).toEqual({
        status: 'down',
        db: 'down',
        pgvector: { available: false, installed: false },
        corpus: { version: null, chunks: 0 },
      });
      expect(response).toSatisfyApiSpec();
      await expect(manager.checkDbConnectivity()).rejects.toThrow();
    });
  });
});
