import path from "node:path";
import { z } from "zod";

// Default cadence for the periodic delta reconciliation sweep. It is cheap (only changed
// sessions are parsed), so it runs hourly rather than the old 12h full-reindex cadence.
const ONE_HOUR_MS = 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_PACE_MS = 25;
const DEFAULT_GATEWAY_URL = "http://127.0.0.1:18789";
const HISTORY_READ_CREDENTIAL_RELATIVE_PATH = path.join(
  "service-credentials",
  "search-indexer-history-read.token",
);

const ConfigSchema = z.object({
  port: z.coerce.number().int().positive().default(4318),
  apiKey: z.string().default(""),
  dbPath: z.string().min(1),
  gatewayUrl: z.string().url().default(DEFAULT_GATEWAY_URL),
  gatewayApiKeyFile: z.string().min(1),
  gatewayRequestTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS),
  sessionPaceMs: z.coerce.number().int().nonnegative().default(DEFAULT_SESSION_PACE_MS),
  openclawConfigPath: z.string().min(1),
  openclawStateDir: z.string().min(1),
  pluginDbPath: z.string().min(1),
  workspaceBasePath: z.string().min(1),
  homeDir: z.string().min(1).optional(),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  reindexIntervalMs: z.coerce.number().int().nonnegative().default(ONE_HOUR_MS),
  /**
   * How long to wait before resuming a full sweep that failed mid-run (issue #424).
   * The resume is tick-aware and health-gated; this is only the pause before the
   * first attempt. 0 disables self-retry (the hourly tick still resumes the sweep).
   */
  fullSweepRetryDelayMs: z.coerce.number().int().nonnegative().default(FIVE_MINUTES_MS),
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
  const gatewayApiKeyFile = env.SEARCH_INDEXER_GATEWAY_API_KEY_FILE
    ? path.resolve(env.SEARCH_INDEXER_GATEWAY_API_KEY_FILE)
    : path.join(openclawStateDir, HISTORY_READ_CREDENTIAL_RELATIVE_PATH);
  return ConfigSchema.parse({
    port: env.SEARCH_INDEXER_PORT,
    apiKey: env.SEARCH_INDEXER_API_KEY,
    dbPath: path.resolve(env.SEARCH_INDEXER_DB_PATH ?? ""),
    gatewayUrl: env.SEARCH_INDEXER_GATEWAY_URL,
    gatewayApiKeyFile,
    gatewayRequestTimeoutMs: env.SEARCH_INDEXER_GATEWAY_REQUEST_TIMEOUT_MS,
    sessionPaceMs: env.SEARCH_INDEXER_SESSION_PACE_MS,
    openclawConfigPath: path.resolve(env.SEARCH_INDEXER_OPENCLAW_CONFIG_PATH ?? ""),
    openclawStateDir,
    pluginDbPath: path.resolve(env.SEARCH_INDEXER_PLUGIN_DB_PATH ?? ""),
    workspaceBasePath: path.resolve(env.SEARCH_INDEXER_WORKSPACE_BASE_PATH ?? ""),
    homeDir: env.SEARCH_INDEXER_HOME_DIR ? path.resolve(env.SEARCH_INDEXER_HOME_DIR) : undefined,
    logLevel: env.SEARCH_INDEXER_LOG_LEVEL,
    reindexIntervalMs: env.SEARCH_INDEXER_REINDEX_INTERVAL_MS,
    fullSweepRetryDelayMs: env.SEARCH_INDEXER_FULL_SWEEP_RETRY_DELAY_MS,
    gatewayHealthUrl: env.SEARCH_INDEXER_GATEWAY_HEALTH_URL?.trim() || undefined,
  });
}
