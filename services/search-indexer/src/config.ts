import fs from "node:fs";
import os from "node:os";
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
  easyConfigPath: z.string().min(1),
  easyStateDir: z.string().min(1),
  pluginDbPath: z.string().min(1),
  workspaceBasePath: z.string().min(1),
  /**
   * The runtime's CONFIG HOME, which is where the skills trees live. Distinct
   * from `easyStateDir` and, on every container deploy, a different directory:
   * the runtime sets `EASY_STATE_DIR=/data/state` while skills-sync writes
   * under the config home. Reading skills from the state dir is #751, and this
   * service held that defect for its whole life.
   */
  easyConfigHome: z.string().min(1),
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
   * Optional runtime health URL. When set, the first reconciliation (and the empty-index
   * bootstrap) waits until the runtime reports healthy, so the indexer does not add load
   * during a long runtime boot. When unset, a fixed startup delay is used instead.
   */
  gatewayHealthUrl: z.string().url().optional(),
});

export type SearchIndexerConfig = z.infer<typeof ConfigSchema>;

/**
 * Where the runtime keeps its config home, for a process that cannot import
 * the canon.
 *
 * `SEARCH_INDEXER_OPENCLAW_CONFIG_HOME` is the answer whenever the deploy
 * gives one, and it should: the deploy already bind-mounts that tree, so the
 * mount is the single source of truth and this service is merely told which
 * path it landed on. The fallback MIRRORS `runtime/src/canon/config-path.ts`
 * (an existing `~/.easy` first, else an existing `~/.openclaw`, else `~/.easy`)
 * for a bare-metal run with no env set. Importing the real resolver is not
 * possible from here -- this is a separate service with its own build -- so
 * `runtime/src/canon/paths.test.ts` source-pins this function instead, the way
 * `config-path.test.ts` pins the container preflight.
 */
export function resolveEasyConfigHomeForIndexer(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  const explicit = env.SEARCH_INDEXER_OPENCLAW_CONFIG_HOME?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const home = homeDir?.trim() || env.SEARCH_INDEXER_HOME_DIR?.trim() || os.homedir();
  const easy = path.join(home, ".easy");
  if (fs.existsSync(easy)) {
    return easy;
  }
  const openclaw = path.join(home, ".openclaw");
  return fs.existsSync(openclaw) ? openclaw : easy;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SearchIndexerConfig {
  const easyStateDir = path.resolve(env.SEARCH_INDEXER_OPENCLAW_STATE_DIR ?? "");
  const homeDir = env.SEARCH_INDEXER_HOME_DIR ? path.resolve(env.SEARCH_INDEXER_HOME_DIR) : undefined;
  const gatewayApiKeyFile = env.SEARCH_INDEXER_GATEWAY_API_KEY_FILE
    ? path.resolve(env.SEARCH_INDEXER_GATEWAY_API_KEY_FILE)
    : path.join(easyStateDir, HISTORY_READ_CREDENTIAL_RELATIVE_PATH);
  return ConfigSchema.parse({
    port: env.SEARCH_INDEXER_PORT,
    apiKey: env.SEARCH_INDEXER_API_KEY,
    dbPath: path.resolve(env.SEARCH_INDEXER_DB_PATH ?? ""),
    gatewayUrl: env.SEARCH_INDEXER_GATEWAY_URL,
    gatewayApiKeyFile,
    gatewayRequestTimeoutMs: env.SEARCH_INDEXER_GATEWAY_REQUEST_TIMEOUT_MS,
    sessionPaceMs: env.SEARCH_INDEXER_SESSION_PACE_MS,
    easyConfigPath: path.resolve(env.SEARCH_INDEXER_OPENCLAW_CONFIG_PATH ?? ""),
    easyStateDir,
    pluginDbPath: path.resolve(env.SEARCH_INDEXER_PLUGIN_DB_PATH ?? ""),
    workspaceBasePath: path.resolve(env.SEARCH_INDEXER_WORKSPACE_BASE_PATH ?? ""),
    easyConfigHome: resolveEasyConfigHomeForIndexer(env, homeDir),
    homeDir,
    logLevel: env.SEARCH_INDEXER_LOG_LEVEL,
    reindexIntervalMs: env.SEARCH_INDEXER_REINDEX_INTERVAL_MS,
    fullSweepRetryDelayMs: env.SEARCH_INDEXER_FULL_SWEEP_RETRY_DELAY_MS,
    gatewayHealthUrl: env.SEARCH_INDEXER_GATEWAY_HEALTH_URL?.trim() || undefined,
  });
}
