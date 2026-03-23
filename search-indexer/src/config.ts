import path from "node:path";
import { z } from "zod";

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

const ConfigSchema = z.object({
  port: z.coerce.number().int().positive().default(4318),
  meiliUrl: z.string().min(1),
  meiliMasterKey: z.string().default(""),
  meiliIndex: z.string().min(1).default("global_search"),
  apiKey: z.string().default(""),
  dbPath: z.string().min(1),
  openclawConfigPath: z.string().min(1),
  openclawStateDir: z.string().min(1),
  pluginDbPath: z.string().min(1),
  workspaceBasePath: z.string().min(1),
  homeDir: z.string().min(1).optional(),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  reindexIntervalMs: z.coerce.number().int().nonnegative().default(TWELVE_HOURS_MS),
});

export type SearchIndexerConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SearchIndexerConfig {
  return ConfigSchema.parse({
    port: env.SEARCH_INDEXER_PORT,
    meiliUrl: env.SEARCH_INDEXER_MEILI_URL,
    meiliMasterKey: env.SEARCH_INDEXER_MEILI_MASTER_KEY,
    meiliIndex: env.SEARCH_INDEXER_MEILI_INDEX,
    apiKey: env.SEARCH_INDEXER_API_KEY,
    dbPath: path.resolve(env.SEARCH_INDEXER_DB_PATH ?? ""),
    openclawConfigPath: path.resolve(env.SEARCH_INDEXER_OPENCLAW_CONFIG_PATH ?? ""),
    openclawStateDir: path.resolve(env.SEARCH_INDEXER_OPENCLAW_STATE_DIR ?? ""),
    pluginDbPath: path.resolve(env.SEARCH_INDEXER_PLUGIN_DB_PATH ?? ""),
    workspaceBasePath: path.resolve(env.SEARCH_INDEXER_WORKSPACE_BASE_PATH ?? ""),
    homeDir: env.SEARCH_INDEXER_HOME_DIR ? path.resolve(env.SEARCH_INDEXER_HOME_DIR) : undefined,
    logLevel: env.SEARCH_INDEXER_LOG_LEVEL,
    reindexIntervalMs: env.SEARCH_INDEXER_REINDEX_INTERVAL_MS,
  });
}
