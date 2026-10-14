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
  playerOneConfigPath: z.string().min(1),
  playerOneStateDir: z.string().min(1),
  pluginDbPath: z.string().min(1),
  workspaceBasePath: z.string().min(1),
  /**
   * The runtime's CONFIG HOME, which is where the skills trees live. Distinct
   * from `playerOneStateDir` and, on every container deploy, a different directory:
   * the runtime sets `PLAYER_ONE_STATE_DIR=/data/state` while skills-sync writes
   * under the config home. Reading skills from the state dir is #751, and this
   * service held that defect for its whole life.
   */
  playerOneConfigHome: z.string().min(1),
  /**
   * The RUNTIME user's home, which is a skill root of its own. It is not this
   * process's home: the indexer runs in its own container, so anything it
   * worked out for itself would name a directory that has nothing to do with
   * the runtime.
   */
  homeDir: z.string().min(1),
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
 * A path this service is TOLD, and never one it works out for itself.
 *
 * The runtime resolves its roots through `runtime/src/canon/paths.ts`, which
 * is the one owner of where anything lives. This is a separate service with
 * its own build and its own container, so it cannot import that canon; what it
 * must NOT do is keep a second copy of the rule, because a copy answers
 * confidently with a directory the runtime has never heard of. Every root
 * therefore arrives as an environment variable from whoever launches the
 * service, beside the mount that provides it, and an unset one is a startup
 * error rather than a guess. A guess here fails silently: a root that is not
 * on disk simply indexes nothing, which is #751 exactly.
 *
 * `path.resolve("")` is the working directory, so an unset variable used to
 * pass a non-empty check and name whatever the container happened to start in.
 */
function requiredPath(env: NodeJS.ProcessEnv, name: string): string {
  const raw = env[name]?.trim();
  if (!raw) {
    throw new Error(
      `${name} is required. The search indexer is told every path it reads by whoever launches it, ` +
        "and resolves none of them itself.",
    );
  }
  return path.resolve(raw);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SearchIndexerConfig {
  const playerOneStateDir = requiredPath(env, "SEARCH_INDEXER_PLAYER_ONE_STATE_DIR");
  const gatewayApiKeyFile = env.SEARCH_INDEXER_GATEWAY_API_KEY_FILE
    ? path.resolve(env.SEARCH_INDEXER_GATEWAY_API_KEY_FILE)
    : path.join(playerOneStateDir, HISTORY_READ_CREDENTIAL_RELATIVE_PATH);
  return ConfigSchema.parse({
    port: env.SEARCH_INDEXER_PORT,
    apiKey: env.SEARCH_INDEXER_API_KEY,
    dbPath: requiredPath(env, "SEARCH_INDEXER_DB_PATH"),
    gatewayUrl: env.SEARCH_INDEXER_GATEWAY_URL,
    gatewayApiKeyFile,
    gatewayRequestTimeoutMs: env.SEARCH_INDEXER_GATEWAY_REQUEST_TIMEOUT_MS,
    sessionPaceMs: env.SEARCH_INDEXER_SESSION_PACE_MS,
    playerOneConfigPath: requiredPath(env, "SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH"),
    playerOneStateDir,
    pluginDbPath: requiredPath(env, "SEARCH_INDEXER_PLUGIN_DB_PATH"),
    workspaceBasePath: requiredPath(env, "SEARCH_INDEXER_WORKSPACE_BASE_PATH"),
    playerOneConfigHome: requiredPath(env, "SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME"),
    homeDir: requiredPath(env, "SEARCH_INDEXER_HOME_DIR"),
    logLevel: env.SEARCH_INDEXER_LOG_LEVEL,
    reindexIntervalMs: env.SEARCH_INDEXER_REINDEX_INTERVAL_MS,
    fullSweepRetryDelayMs: env.SEARCH_INDEXER_FULL_SWEEP_RETRY_DELAY_MS,
    gatewayHealthUrl: env.SEARCH_INDEXER_GATEWAY_HEALTH_URL?.trim() || undefined,
  });
}
