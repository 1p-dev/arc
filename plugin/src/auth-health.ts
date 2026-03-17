/**
 * OAuth token health monitor.
 *
 * Periodically scans auth-profiles.json for OAuth tokens and logs their
 * expiry status. Actual token refresh is handled by pi-ai's built-in
 * mechanism (which uses file locking). We deliberately do NOT refresh here
 * to avoid a race condition: Anthropic rotates refresh tokens on every use,
 * so two independent refresh calls revoke each other's tokens.
 *
 * Runs as a background interval inside the plugin process.
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const AUTH_PROFILE_FILENAME = "auth-profiles.json";

/** Check every 15 minutes. */
const CHECK_INTERVAL_MS = 15 * 60 * 1000;

/** Log a warning when tokens expire within the next 30 minutes. */
const WARN_THRESHOLD_MS = 30 * 60 * 1000;

type Logger = { info(msg: string): void; warn(msg: string): void; error(msg: string): void };

// ---------------------------------------------------------------------------
// Persistent debug log (survives process restarts)
// ---------------------------------------------------------------------------

function resolveDebugLogPath(): string {
  // Docker: /data/state is the persistent volume (not just /data, which may
  // exist on bare-metal hosts without write permission).
  if (fs.existsSync("/data/state")) return "/data/oauth-debug.log";
  return path.join(os.homedir(), ".openclaw", "oauth-debug.log");
}

function debugLog(event: string, data: Record<string, unknown>): void {
  try {
    const ts = new Date().toISOString();
    const line = JSON.stringify({ ts, event, ...data });
    fs.appendFileSync(resolveDebugLogPath(), line + "\n");
  } catch {
    // Best effort -- don't crash if write fails.
  }
}

/** Hash a token for safe logging (last 8 chars). */
function tokenTail(token: string | undefined): string {
  if (!token) return "NONE";
  return token.slice(-8);
}

type OAuthCredential = {
  type: "oauth";
  provider: string;
  access: string;
  refresh: string;
  expires: number;
  clientId?: string;
};

type AuthProfileStore = {
  version: number;
  profiles: Record<string, unknown>;
  order?: Record<string, string[]>;
  lastGood?: Record<string, string>;
  usageStats?: Record<string, unknown>;
};

// ---------------------------------------------------------------------------
// Auth store I/O (read-only)
// ---------------------------------------------------------------------------

function resolveStateDir(): string {
  return path.join(os.homedir(), ".openclaw");
}

function loadAuthStore(agentDir: string): AuthProfileStore | null {
  const filePath = path.join(agentDir, AUTH_PROFILE_FILENAME);
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.profiles) {
      return parsed as AuthProfileStore;
    }
  } catch {
    // File doesn't exist or is invalid.
  }
  return null;
}

// ---------------------------------------------------------------------------
// Health check loop
// ---------------------------------------------------------------------------

function isOAuthCredential(cred: unknown): cred is OAuthCredential {
  return (
    typeof cred === "object" &&
    cred !== null &&
    (cred as Record<string, unknown>).type === "oauth" &&
    typeof (cred as Record<string, unknown>).access === "string" &&
    typeof (cred as Record<string, unknown>).refresh === "string" &&
    typeof (cred as Record<string, unknown>).expires === "number"
  );
}

async function runHealthCheck(log: Logger): Promise<void> {
  const stateDir = resolveStateDir();

  // Check all paths where auth-profiles.json might live.
  const checkPaths = [
    path.join(stateDir, "agents", "main", "agent"),
    path.join(stateDir, "agents", "default", "agent"),
  ];

  const seen = new Set<string>();
  const snapshot: Record<string, unknown>[] = [];

  for (const agentDir of checkPaths) {
    const filePath = path.join(agentDir, AUTH_PROFILE_FILENAME);

    // Resolve symlink target for diagnostics
    let realPath = filePath;
    let isSymlink = false;
    try {
      const stat = fs.lstatSync(filePath);
      isSymlink = stat.isSymbolicLink();
      if (isSymlink) realPath = fs.realpathSync(filePath);
    } catch {
      continue;
    }

    // Skip if we already checked this real file
    if (seen.has(realPath)) continue;
    seen.add(realPath);

    const store = loadAuthStore(agentDir);
    if (!store) continue;

    const now = Date.now();

    for (const [profileId, cred] of Object.entries(store.profiles)) {
      if (!isOAuthCredential(cred)) continue;

      const timeLeft = cred.expires - now;
      const hasRefresh = !!cred.refresh;
      const refreshTail = tokenTail(cred.refresh);
      const usageStats = (store.usageStats as Record<string, Record<string, unknown>> | undefined)?.[profileId];

      // Always write to debug log for every check
      const entry = {
        profileId,
        provider: cred.provider,
        expiresIn: `${Math.round(timeLeft / 60000)}m`,
        expiresAt: new Date(cred.expires).toISOString(),
        hasRefresh,
        refreshTail,
        isSymlink,
        realPath,
        usageStats: usageStats || null,
      };
      snapshot.push(entry);

      if (timeLeft <= 0) {
        log.warn(`[auth-health] ${profileId}: token expired ${Math.round(-timeLeft / 60000)}m ago (gateway will refresh on next use)`);
      } else if (timeLeft < WARN_THRESHOLD_MS) {
        log.info(`[auth-health] ${profileId}: token expires in ${Math.round(timeLeft / 60000)}m (gateway will refresh on next use)`);
      }
    }
  }

  if (snapshot.length > 0) {
    debugLog("health_check", { profiles: snapshot });
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let intervalHandle: ReturnType<typeof setInterval> | null = null;

/**
 * Start the periodic auth health check.
 * Safe to call multiple times -- only one interval runs.
 */
export function startAuthHealthCheck(log: Logger): void {
  if (intervalHandle) return;

  log.info(`[auth-health] starting periodic check (every ${CHECK_INTERVAL_MS / 60000}m)`);

  // Run once immediately (async, don't block startup).
  runHealthCheck(log).catch((err) => log.warn(`[auth-health] initial check failed: ${err}`));

  intervalHandle = setInterval(() => {
    runHealthCheck(log).catch((err) => log.warn(`[auth-health] check failed: ${err}`));
  }, CHECK_INTERVAL_MS);

  // Don't prevent the process from exiting.
  if (intervalHandle && typeof intervalHandle === "object" && "unref" in intervalHandle) {
    intervalHandle.unref();
  }
}

/** Stop the periodic check. */
export function stopAuthHealthCheck(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
