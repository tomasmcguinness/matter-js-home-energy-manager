import { JsonFileStorage } from './json/JsonFileStorage.js'
import type { Storage } from './types.js'

export * from './types.js'

export interface StorageConfig {
  /** Backend name. Only "json" exists today; add e.g. "sqlite" here later. */
  driver: 'json'
  dataDir: string
}

/**
 * The one place a storage backend is chosen. To move to a database, implement
 * the `Storage` interface (storage/types.ts) and add a case here — no domain
 * code changes.
 */
export function createStorage(config: StorageConfig): Storage {
  switch (config.driver) {
    case 'json':
      return new JsonFileStorage(config.dataDir)
    default:
      throw new Error(`Unknown storage driver: ${String((config as { driver: string }).driver)}`)
  }
}
