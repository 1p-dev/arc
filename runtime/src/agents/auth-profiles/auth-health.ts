/**
 * OAuth token health monitor + proactive refresh.
 *
 * Periodically scans auth-profiles.json for OAuth tokens and logs their
 * expiry status. It proactively refreshes tokens 2 hours before expiry to
 * reduce expiry-window risk and keep valid access uninterrupted.
 *
 * The plugin schedules refresh intent. The runtime owns provider exchange,
 * two-phase persistence, diagnostics, CLI projection, and cache signalling.
 *
 * Runs as a job on the gateway's maintenance scheduler (#13), so a check never
 * shares a tick with another maintenance job. The 2h refresh window absorbs any
 * wait in its queue.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolvePlayerOneCanonicalAuthDir as getCanonicalAuthDir,
  resolvePlayerOneStateDir as getStateDir,
} from "../../canon/paths.js";
import { isProviderExtensionInstalled } from "../../canon/provider-extension-installed.js";
import { coerceSecretRef } from "../../config/types.secrets.js";
import { registerMaintenanceJob } from "../../gateway/maintenance-scheduler.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import { refreshProviderOAuthProfile } from "./provider-refresh.js";
import { loadAuthProfileStore } from "./store.js";
import { isAuthSingleStore } from "./symlinks.js";
import type { AuthProfileCredential } from "./types.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const AUTH_PROFILE_FILENAME = "auth-profiles.json";

/** Check every 15 minutes. */
const CHECK_INTERVAL_MS = 15 * 60 * 1000;

/** Log a warning when tokens expire within the next 30 minutes. */
const WARN_THRESHOLD_MS = 30 * 60 * 1000;

/** Proactively refresh tokens 2 hours before expiry. */
const PROACTIVE_REFRESH_THRESHOLD_MS = 2 * 60 * 60 * 1000;

/** Don't attempt proactive refresh more than once per 10 minutes per profile. */
const REFRESH_COOLDOWN_MS = 10 * 60 * 1000;

type Logger = { info(msg: string): void; warn(msg: string): void; error(msg: string): void };

type StoredOAuthCredential /* secret-scan-ok: credential shape only */ = AuthProfileCredential & {
  type: "oauth";
  provider: string;
  access?: string;
  refresh?: string;
  expires: number;
  clientId?: string;
};

type AuthProfileStore = {
  version: number;
  profiles: Record<string, unknown>;
  order?: Record<string, string[]>;
  lastGood?: Record<string, string>;
  usageStats?: Record<string, unknown>;
  externalCliRemoved?: Record<string, unknown>;
};

// ---------------------------------------------------------------------------
// Auth store I/O (read-only)
// ---------------------------------------------------------------------------

type AuthStoreReadState = { status: "ok"; store: AuthProfileStore } | { status: "missing" | "unreadable" };

function loadAuthStoreState(agentDir: string): AuthStoreReadState {
  const filePath = path.join(agentDir, AUTH_PROFILE_FILENAME);
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.profiles) {
      return { status: "ok", store: parsed as AuthProfileStore };
    }
    return { status: "unreadable" };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "unreadable" };
  }
}

function loadAuthStore(agentDir: string): AuthProfileStore | null {
  const state = loadAuthStoreState(agentDir);
  return state.status === "ok" ? state.store : null;
}

type HealthProfileCandidate = {
  profileId: string;
  credential: unknown;
  bootstrap: boolean;
};

function selectHealthProfileCandidates(params: {
  store: AuthProfileStore;
  persistedStore: AuthProfileStore | null;
  singleStore: boolean;
}): HealthProfileCandidate[] {
  if (!params.singleStore) {
    return Object.entries(params.store.profiles).map(([profileId, credential]) => ({
      profileId,
      credential,
      bootstrap: false,
    }));
  }

  const persistedProfiles = params.persistedStore?.profiles ?? {};
  const profileIds = new Set([...Object.keys(params.store.profiles), ...Object.keys(persistedProfiles)]);
  const candidates: HealthProfileCandidate[] = [];
  for (const profileId of profileIds) {
    // The raw canonical tombstone is explicit operator intent. A read-only CLI
    // overlay can never lift it or trigger an automatic reconnect.
    if (Object.hasOwn(params.persistedStore?.externalCliRemoved ?? {}, profileId)) {
      continue;
    }
    const canonical = Object.hasOwn(persistedProfiles, profileId);
    const credential = canonical ? persistedProfiles[profileId] : params.store.profiles[profileId];
    if (credential === undefined) {
      continue;
    }
    candidates.push({ profileId, credential, bootstrap: !canonical });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Health check loop
// ---------------------------------------------------------------------------

function isOAuthCredential(cred: unknown): cred is StoredOAuthCredential {
  if (!cred || typeof cred !== "object") {
    return false;
  }
  const candidate = cred as Record<string, unknown>;
  if (
    candidate.type !== "oauth" ||
    typeof candidate.provider !== "string" ||
    typeof candidate.expires !== "number" ||
    !Number.isFinite(candidate.expires)
  ) {
    return false;
  }
  return evaluateStoredCredentialEligibility({
    credential: candidate as AuthProfileCredential,
  }).eligible;
}

function hasOAuthRefreshMaterial(cred: StoredOAuthCredential): boolean {
  return Boolean(cred.refresh?.trim()) || coerceSecretRef(cred.oauthRef) !== null;
}

// ---------------------------------------------------------------------------
// Proactive token refresh
// ---------------------------------------------------------------------------

/** Track last refresh attempt per profile to avoid hammering. */
const lastRefreshAttempt = new Map<string, number>();

/**
 * Attempt a proactive token refresh for an OAuth credential.
 * Returns true if refresh succeeded, false otherwise.
 */
async function proactiveRefresh(
  profileId: string,
  cred: StoredOAuthCredential,
  agentDir: string,
  log: Logger,
  bootstrapCredential?: {
    profileId: string;
    credential: StoredOAuthCredential; // secret-scan-ok: in-memory CLI credential
  },
): Promise<boolean> {
  // Cooldown check
  const lastAttempt = lastRefreshAttempt.get(profileId) ?? 0;
  if (Date.now() - lastAttempt < REFRESH_COOLDOWN_MS) {
    return false;
  }
  lastRefreshAttempt.set(profileId, Date.now());

  // Under single-store (the default), refresh the canonical directly rather
  // than a possibly divergent per-agent path.
  const writeDir = isAuthSingleStore() ? getCanonicalAuthDir() : agentDir;
  log.info(`[auth-health] Proactive refresh requested for ${profileId}`);
  const replaced = await refreshProviderOAuthProfile({
    profileId,
    provider: cred.provider,
    source: "proactive_refresh",
    agentDir: writeDir,
    ...(bootstrapCredential ? { bootstrapCredential } : {}),
  });
  if (
    replaced.status === "terminal_suppressed" ||
    replaced.status === "retry_deferred" ||
    replaced.status === "extension_not_installed"
  ) {
    return false;
  }
  if (replaced.status !== "updated") {
    const code = replaced.status === "exchange_failed" ? replaced.diagnostic.code : replaced.status;
    log.error(
      `[auth-health] OAuth refresh failed profile=${profileId} provider=${cred.provider} status=${replaced.status} code=${code}${
        typeof (cred as { expires?: number }).expires === "number" && (cred as { expires: number }).expires > Date.now()
          ? `; the credential still works until ${new Date((cred as { expires: number }).expires).toISOString()}, reconnect before then`
          : ""
      }`,
    );
    return false;
  }

  log.info(
    `[auth-health] Proactive refresh succeeded for ${profileId} (expires ${new Date(replaced.credential.expires).toISOString()})`,
  );
  return true;
}

async function runHealthCheck(log: Logger): Promise<void> {
  const t0 = Date.now();
  log.info("[auth-health] check starting");
  const stateDir = getStateDir();
  const singleStore = isAuthSingleStore();

  // Check all paths where auth-profiles.json might live.
  const checkPaths = singleStore
    ? [getCanonicalAuthDir()]
    : [
        path.join(stateDir, "agents", "main", "agent"),
        path.join(stateDir, "agents", "default", "agent"),
        getCanonicalAuthDir(),
      ];

  const seen = new Set<string>();
  let profileCount = 0;

  for (const agentDir of checkPaths) {
    const filePath = path.join(agentDir, AUTH_PROFILE_FILENAME);

    // Resolve symlink target for diagnostics
    let realPath = filePath;
    try {
      const tStat = Date.now();
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink()) {
        realPath = fs.realpathSync(filePath);
      }
      const statMs = Date.now() - tStat;
      if (statMs > 50) {
        log.warn(`[auth-health] slow sync stat: ${statMs}ms for ${filePath}`);
      }
    } catch {
      // A single-store runtime load can still contain a CLI-imported profile
      // even when no canonical JSON file exists yet. Legacy mode remains a raw
      // filesystem scan, so a missing path there has nothing to inspect.
      if (!singleStore) {
        continue;
      }
    }

    // Skip if we already checked this real file
    if (seen.has(realPath)) {
      continue;
    }
    seen.add(realPath);

    const tRead = Date.now();
    let store: AuthProfileStore | null;
    let persistedStore: AuthProfileStore | null = null;
    try {
      // The runtime loader merges external CLI credentials in memory. Store
      // loads are intentionally disk-write-free, so raw JSON alone can miss a
      // CLI-only OAuth account that still needs proactive health monitoring.
      if (singleStore) {
        const persistedState = loadAuthStoreState(agentDir);
        if (persistedState.status === "unreadable") {
          log.warn("[auth-health] canonical auth store unreadable; health check deferred");
          continue;
        }
        persistedStore = persistedState.status === "ok" ? persistedState.store : null;
        store = loadAuthProfileStore();
      } else {
        store = loadAuthStore(agentDir);
      }
    } catch {
      store = null;
    }
    const readMs = Date.now() - tRead;
    if (readMs > 50) {
      log.warn(`[auth-health] slow sync read: ${readMs}ms for ${agentDir}`);
    }
    if (!store) {
      continue;
    }

    const now = Date.now();

    for (const candidate of selectHealthProfileCandidates({
      store,
      persistedStore,
      singleStore,
    })) {
      const { profileId, credential: cred } = candidate;
      if (!isOAuthCredential(cred)) {
        continue;
      }
      if (!isProviderExtensionInstalled(cred.provider, "oauth")) {
        continue;
      }

      const timeLeft = cred.expires - now;
      const hasRefresh = hasOAuthRefreshMaterial(cred);
      profileCount += 1;

      // Proactive refresh: refresh when the token is within the threshold of
      // expiry AND when it has already expired. The expired case matters when
      // the runtime was down past expiry -- the only way back is to spend the
      // refresh token, since reactive (pi-ai) refresh is unreliable (the reason
      // this proactive path exists). The per-profile cooldown stops us hammering
      // a genuinely dead refresh token.
      if (timeLeft < PROACTIVE_REFRESH_THRESHOLD_MS && hasRefresh) {
        if (timeLeft <= 0) {
          log.warn(
            `[auth-health] ${profileId}: token expired ${Math.round(-timeLeft / 60000)}m ago -- attempting refresh`,
          );
        }
        const bootstrapCredential = candidate.bootstrap // secret-scan-ok: add-only runtime credential
          ? { profileId, credential: cred }
          : undefined;
        await proactiveRefresh(profileId, cred, agentDir, log, bootstrapCredential);
      } else if (timeLeft < WARN_THRESHOLD_MS) {
        log.info(`[auth-health] ${profileId}: token expires in ${Math.round(timeLeft / 60000)}m`);
      }
    }
  }

  log.info(`[auth-health] check completed in ${Date.now() - t0}ms (${profileCount} profiles)`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Takes the check off the maintenance scheduler; null while this module copy has not put it there. */
let unregisterCheck: (() => void) | null = null;

/**
 * Start the periodic auth health check: first check at the scheduler's start,
 * then every 15 minutes. Safe to call multiple times -- only one job runs. The
 * boot sequence calls it again on an in-process restart, and the scheduler
 * hands the job on to the next one. A start from another module copy (the
 * plugin loader evaluates core modules a second time) is refused by the
 * scheduler, which takes one job per name.
 */
export function startAuthHealthCheck(log: Logger): void {
  if (unregisterCheck) {
    return;
  }
  // The boot sequence calls this: a refusal degrades the check, never the boot.
  try {
    unregisterCheck = registerMaintenanceJob({
      name: "auth-health-check",
      label: "Sign-in token check",
      description: "Checks the saved provider sign-ins and renews each one about two hours before it expires.",
      intervalMs: CHECK_INTERVAL_MS,
      initialDelayMs: 0,
      run: () => runHealthCheck(log),
      onError: (err) => log.warn(`[auth-health] check failed: ${String(err)}`),
    });
  } catch (err) {
    log.info(`[auth-health] periodic check not started here: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  log.info(`[auth-health] starting periodic check (every ${CHECK_INTERVAL_MS / 60000}m)`);
}

/** Stop the periodic check: its job leaves the maintenance scheduler. */
export function stopAuthHealthCheck(): void {
  unregisterCheck?.();
  unregisterCheck = null;
}

export const __testing = {
  CHECK_INTERVAL_MS,
  clearRefreshAttempts: () => lastRefreshAttempt.clear(),
  hasOAuthRefreshMaterial,
  isOAuthCredential,
  proactiveRefresh,
  runHealthCheck,
  selectHealthProfileCandidates,
};
