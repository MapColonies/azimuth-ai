import { type ConfigInstance, config } from '@map-colonies/config';
import { azimuthAiSchema, type AzimuthAiConfigType } from './schema';

// Choose here the type of the config instance and import this type from the entire application
type ConfigType = ConfigInstance<AzimuthAiConfigType>;
type DbConfig = AzimuthAiConfigType['services']['db'];

let configInstance: ConfigType | undefined;

/**
 * Initializes the configuration by fetching it from the server.
 * This should only be called from the instrumentation file.
 * @returns A Promise that resolves when the configuration is successfully initialized.
 */
async function initConfig(offlineMode?: boolean): Promise<void> {
  configInstance = await config({
    schema: azimuthAiSchema,
    offlineMode,
  });
}

function getConfig(): ConfigType {
  if (!configInstance) {
    throw new Error('config not initialized');
  }
  return configInstance;
}

export { getConfig, initConfig };
export type { ConfigType, DbConfig };
