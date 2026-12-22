// this import must be called before the first import of tsyringe
import 'reflect-metadata';
import { createServer } from 'node:http';
import { createTerminus } from '@godaddy/terminus';
import type { Logger } from '@map-colonies/js-logger';
import type { Pool } from 'pg';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import { runMigrations } from '@common/db/migrations';
import { HealthManager } from './health/models/healthManager';
import { CorpusIngestionService } from './corpus/corpusIngestionService';
import { QaLogPurger } from './qaLog/qaLogPurger';
import { ConversationPurger } from './conversations/conversationPurger';
import { getApp } from './app';

void getApp()
  .then(async ([app, container]) => {
    const logger = container.resolve<Logger>(SERVICES.LOGGER);
    const config = container.resolve<ConfigType>(SERVICES.CONFIG);
    const port = config.get('server.port');

    const dbConfig = config.get('services.db');
    if (dbConfig.runMigrations) {
      // fails (and stops the startup) when a migration fails, e.g. when the pgvector extension is not installed
      await runMigrations(container.resolve<Pool>(SERVICES.PG_POOL), { directory: dbConfig.migrationsPath, schema: dbConfig.schema, logger });
    } else {
      logger.warn('database migrations are disabled (services.db.runMigrations=false)');
    }

    const healthManager = container.resolve(HealthManager);
    const server = createTerminus(createServer(app), {
      healthChecks: {
        // liveness stays cheap on purpose: a database outage must not restart the pod
        '/liveness': async (): Promise<void> => Promise.resolve(),
        // readiness fails (503) while the database is unreachable, which takes the pod out of the Route
        '/readiness': async (): Promise<void> => healthManager.checkDbConnectivity(),
      },
      onSignal: container.resolve('onSignal'),
    });

    server.listen(port, () => {
      logger.info(`app started on port ${port}`);
      // in the background: the chat endpoint answers 503 not_ready until the first corpus is active
      container.resolve(CorpusIngestionService).start();
      // in the background too: deletes the grading log rows past their retention
      container.resolve(QaLogPurger).start();
      // and the conversations past their expiry
      container.resolve(ConversationPurger).start();
    });
  })
  .catch((error: Error) => {
    console.error('😢 - failed initializing the server');
    console.error(error);
    process.exit(1);
  });
