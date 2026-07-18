import path from "node:path";
import { z } from "zod";

// Default cadence for the periodic delta reconciliation sweep. It is cheap (only changed
// sessions are parsed), so it runs hourly rather than the old 12h full-reindex cadence.
const ONE_HOUR_MS = 60 * 60 * 1000;

const ConfigSchema = z.object({
  port: z.coerce.number().int().positive().default(4318),
  apiKey: z.string().default(""),
  dbPath: z.string().min(1),
  openclawConfigPath: z.string().min(1),
  openclawStateDir: z.string().min(1),
  easyDbPath: z.string().min(1),
  pluginDbPath: z.string().min(1),
  workspaceBasePath: z.string().min(1),
  homeDir: z.string().min(1).optional(),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  reindexIntervalMs: z.coerce.number().int().nonnegative().default(ONE_HOUR_MS),
  /**
   * Optional gateway health URL. When set, the first reconciliation (and the empty-index
   * bootstrap) waits until the gateway reports healthy, so the indexer does not add load
   * during a long gateway boot. When unset, a fixed startup delay is used instead.
   */
  gatewayHealthUrl: z.string().url().optional(),
});

export type SearchIndexerConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SearchIndexerConfig {
  const openclawStateDir = path.resolve(env.SEARCH_INDEXER_OPENCLAW_STATE_DIR ?? "");
  return ConfigSchema.parse({
    port: env.SEARCH_INDEXER_PORT,
    apiKey: env.SEARCH_INDEXER_API_KEY,
    dbPath: path.resolve(env.SEARCH_INDEXER_DB_PATH ?? ""),
    openclawConfigPath: path.resolve(env.SEARCH_INDEXER_OPENCLAW_CONFIG_PATH ?? ""),
    openclawStateDir,
    easyDbPath: path.resolve(
      env.SEARCH_INDEXER_EASY_DB_PATH ?? path.join(openclawStateDir, "easy.db"),
    ),
    pluginDbPath: path.resolve(env.SEARCH_INDEXER_PLUGIN_DB_PATH ?? ""),
    workspaceBasePath: path.resolve(env.SEARCH_INDEXER_WORKSPACE_BASE_PATH ?? ""),
    homeDir: env.SEARCH_INDEXER_HOME_DIR ? path.resolve(env.SEARCH_INDEXER_HOME_DIR) : undefined,
    logLevel: env.SEARCH_INDEXER_LOG_LEVEL,
    reindexIntervalMs: env.SEARCH_INDEXER_REINDEX_INTERVAL_MS,
    gatewayHealthUrl: env.SEARCH_INDEXER_GATEWAY_HEALTH_URL?.trim() || undefined,
  });
}
