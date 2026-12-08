import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getConfig, initConfig } from '@common/config';

const ENV_KEYS = [
  'DB_HOST',
  'DB_PORT',
  'DB_PASSWORD',
  'DB_SSL_ENABLED',
  'CORS_ALLOWED_ORIGINS',
  'LLM_FALLBACK_MODELS',
  'HANDOFF_CONTACT_NAME',
  'HANDOFF_CONTACT_URL',
  'HANDOFF_CHANNEL',
];

describe('config', () => {
  beforeEach(() => {
    ENV_KEYS.forEach((key) => Reflect.deleteProperty(process.env, key));
  });

  afterEach(() => {
    ENV_KEYS.forEach((key) => Reflect.deleteProperty(process.env, key));
  });

  it('should load and validate the local azimuth-ai schema in offline mode', async () => {
    await initConfig(true);

    const services = getConfig().get('services');

    expect(services.db).toMatchObject({ database: 'azimuth_test', user: 'azimuth', schema: 'public', runMigrations: true });
    expect(services.embeddings).toMatchObject({ model: 'Xenova/bge-small-en-v1.5', dimensions: 384, allowRemoteModels: true });
    expect(services.portal.url).toBe('https://portal.test/developer-portal');
    expect(services.retrieval).toMatchObject({ candidates: 30, topK: 8, rrfK: 60, pathWeights: [] });
    expect(services.cors.allowedOrigins).toEqual(['https://portal.test']);
    // the boilerplate part of the schema still applies
    expect(getConfig().get('server.port')).toBe(8080);
  });

  it('should override values by the environment variables declared in the schema', async () => {
    process.env.DB_HOST = 'db.example.internal';
    process.env.DB_PORT = '6543';
    process.env.DB_PASSWORD = 's3cret';
    process.env.DB_SSL_ENABLED = 'true';
    process.env.CORS_ALLOWED_ORIGINS = '["https://portal.example.internal"]';
    process.env.LLM_FALLBACK_MODELS = '["a/b","c/d"]';

    await initConfig(true);

    const services = getConfig().get('services');

    expect(services.db).toMatchObject({ host: 'db.example.internal', port: 6543, password: 's3cret', ssl: { enabled: true } });
    expect(services.cors.allowedOrigins).toEqual(['https://portal.example.internal']);
    expect(services.llm.fallbackModels).toEqual(['a/b', 'c/d']);
  });

  it('should default the hand-off contact to a clear placeholder and take it from the environment', async () => {
    await initConfig(true);

    expect(getConfig().get('services.handoff')).toEqual({ contactName: 'the MapColonies support contact (not configured yet)' });

    process.env.HANDOFF_CONTACT_NAME = 'the Geo Support desk';
    process.env.HANDOFF_CONTACT_URL = 'https://support.example.test/geo';
    process.env.HANDOFF_CHANNEL = '#geo-support';
    await initConfig(true);

    expect(getConfig().get('services.handoff')).toEqual({
      contactName: 'the Geo Support desk',
      contactUrl: 'https://support.example.test/geo',
      channel: '#geo-support',
    });
  });

  it('should reject a config that violates the schema', async () => {
    process.env.DB_PORT = '70000';

    await expect(initConfig(true)).rejects.toThrow('Config validation error');
  });
});
