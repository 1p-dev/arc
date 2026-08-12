import path from "node:path";
import { loadConfig } from "../config/config.js";
import { CONFIG_DIR } from "../utils.js";
import {
  extractBrowserUserDataDir,
  isInsideDirectory,
  readBrowserProcessSnapshot,
  readBrowserProcessTable,
  selectOwnedBrowserProcesses,
  type BrowserProcessEntry,
  type BrowserProcessSnapshot,
} from "./chrome-mcp-orphans.js";
import {
  listRecentBrowserSessionReleases,
  type BrowserSessionRelease,
} from "./chrome-mcp-sweeper.js";
import { listChromeMcpSessions, type ChromeMcpSessionInfo } from "./chrome-mcp.js";
import { resolveBrowserConfig, resolveProfile } from "./config.js";

export type BrowserResourceSession = {
  profile: string;
  transportPid: number | null;
  ageMs: number;
  idleMs: number;
  ready: boolean;
  activeCalls: number;
  owned: boolean;
};

export type BrowserProcessResources = {
  /** Whether the host exposed a trustworthy full process inventory. */
  available: boolean;
  /** Ownership-proved Easy-managed Chrome and transport processes. */
  count: number | null;
  /** Sum of RssAnon when every counted process supplied it; otherwise unknown. */
  privateBytes: number | null;
  /** Counted processes whose RssAnon value was available. */
  measuredCount: number;
};

export type BrowserResourcePayload = {
  sessions: BrowserResourceSession[];
  recentReleases: BrowserSessionRelease[];
  processes: BrowserProcessResources;
};

export type BrowserResourceDiagnostics = {
  processNotes: Map<number, string>;
  payload: BrowserResourcePayload;
  hasInactiveOwnedSession: boolean;
};

const browserResourceDeps = {
  listChromeMcpSessions,
  listRecentBrowserSessionReleases,
  loadConfig,
  readBrowserProcessSnapshot,
};

// A full Linux process inventory is synchronous and relatively expensive.
// Status clients poll together, so share one short-lived snapshot across the
// UI and agent tool rather than rescanning /proc once per connected client.
const BROWSER_RESOURCE_CACHE_TTL_MS = 10_000;
let browserResourceCache: { atMs: number; diagnostics: BrowserResourceDiagnostics } | null = null;

export type BrowserResourceDiagnosticsDepsOverrides = Partial<{
  listChromeMcpSessions: typeof listChromeMcpSessions;
  listRecentBrowserSessionReleases: typeof listRecentBrowserSessionReleases;
  loadConfig: typeof loadConfig;
  readBrowserProcessSnapshot: typeof readBrowserProcessSnapshot;
  /** Compatibility seam retained for resource-status-tool tests. */
  readBrowserProcessTable: typeof readBrowserProcessTable;
}>;

// oxlint-disable-next-line no-underscore-dangle -- Explicit test-only compatibility seam.
export const __testing = {
  setDepsForTest(overrides: BrowserResourceDiagnosticsDepsOverrides | null) {
    browserResourceCache = null;
    browserResourceDeps.listChromeMcpSessions =
      overrides?.listChromeMcpSessions ?? listChromeMcpSessions;
    browserResourceDeps.listRecentBrowserSessionReleases =
      overrides?.listRecentBrowserSessionReleases ?? listRecentBrowserSessionReleases;
    browserResourceDeps.loadConfig = overrides?.loadConfig ?? loadConfig;
    browserResourceDeps.readBrowserProcessSnapshot = overrides?.readBrowserProcessSnapshot
      ? overrides.readBrowserProcessSnapshot
      : overrides?.readBrowserProcessTable
        ? () => ({ available: true, processes: overrides.readBrowserProcessTable?.() ?? [] })
        : readBrowserProcessSnapshot;
  },
};

function liveBrowserSessionNote(session: ChromeMcpSessionInfo): string {
  return `browser session, profile ${session.profile}, idle ${Math.max(0, Math.floor(session.idleMs / 60_000))}m`;
}

function summarizeOwnedProcesses(
  processSnapshot: BrowserProcessSnapshot,
  ownershipProvedPids: Set<number>,
): BrowserProcessResources {
  if (!processSnapshot.available) {
    return { available: false, count: null, privateBytes: null, measuredCount: 0 };
  }

  const processByPid = new Map(processSnapshot.processes.map((entry) => [entry.pid, entry]));
  const ownedProcesses = Array.from(ownershipProvedPids, (pid) => processByPid.get(pid)).filter(
    (entry): entry is BrowserProcessEntry => entry !== undefined,
  );
  const measured = ownedProcesses.filter(
    (entry) =>
      typeof entry.rssAnonBytes === "number" &&
      Number.isFinite(entry.rssAnonBytes) &&
      entry.rssAnonBytes >= 0,
  );

  return {
    available: true,
    count: ownedProcesses.length,
    privateBytes:
      measured.length === ownedProcesses.length
        ? measured.reduce((total, entry) => total + (entry.rssAnonBytes ?? 0), 0)
        : null,
    measuredCount: measured.length,
  };
}

export function readBrowserResourceDiagnostics(
  nowMs = Date.now(),
  options: { fresh?: boolean } = {},
): BrowserResourceDiagnostics {
  if (
    !options.fresh &&
    browserResourceCache &&
    nowMs >= browserResourceCache.atMs &&
    nowMs - browserResourceCache.atMs < BROWSER_RESOURCE_CACHE_TTL_MS
  ) {
    return browserResourceCache.diagnostics;
  }
  const managedRoot = path.join(CONFIG_DIR, "browser");
  let sessions: ChromeMcpSessionInfo[] = [];
  let recentReleases: BrowserSessionRelease[] = [];
  try {
    sessions = browserResourceDeps.listChromeMcpSessions(nowMs);
  } catch {
    // Resource status stays available even when browser inventory does not.
  }
  try {
    recentReleases = browserResourceDeps.listRecentBrowserSessionReleases(nowMs);
  } catch {
    // A missing release history must not hide the rest of the resource reading.
  }

  const safeSessions = sessions.map((session) => ({
    profile: session.profile,
    transportPid: session.transportPid,
    ageMs: session.ageMs,
    idleMs: session.idleMs,
    ready: session.ready,
    activeCalls: session.activeCalls,
    owned:
      typeof session.userDataDir === "string" &&
      isInsideDirectory(managedRoot, session.userDataDir),
  }));
  const processNotes = new Map<number, string>();
  const liveByTransportPid = new Map<number, ChromeMcpSessionInfo>();
  const liveByUserDataDir = new Map<string, ChromeMcpSessionInfo>();
  for (const session of sessions) {
    const userDataDir = session.userDataDir;
    if (!userDataDir || !isInsideDirectory(managedRoot, userDataDir)) {
      continue;
    }
    if (typeof session.transportPid === "number" && session.transportPid > 0) {
      liveByTransportPid.set(session.transportPid, session);
    }
    liveByUserDataDir.set(path.resolve(userDataDir), session);
  }

  let processSnapshot: BrowserProcessSnapshot = { available: false, processes: [] };
  try {
    processSnapshot = browserResourceDeps.readBrowserProcessSnapshot();
  } catch {
    // Process inspection is unavailable, not an empty inventory.
  }

  const configuredExistingSessions = new Set<string>();
  try {
    const cfg = browserResourceDeps.loadConfig();
    const resolved = resolveBrowserConfig(cfg.browser, cfg);
    for (const profileName of Object.keys(resolved.profiles)) {
      const profile = resolveProfile(resolved, profileName);
      if (
        profile?.driver === "existing-session" &&
        profile.userDataDir &&
        isInsideDirectory(managedRoot, profile.userDataDir)
      ) {
        configuredExistingSessions.add(path.resolve(profile.userDataDir));
      }
    }
  } catch {
    // Configuration only enriches process notes; it does not gate the inventory.
  }

  const processByPid = new Map(processSnapshot.processes.map((entry) => [entry.pid, entry]));
  const ownershipProvedPids = new Set(
    selectOwnedBrowserProcesses({ processes: processSnapshot.processes, managedRoot }).reap,
  );
  for (const [pid, session] of liveByTransportPid) {
    processNotes.set(pid, liveBrowserSessionNote(session));
  }
  for (const processEntry of processByPid.values()) {
    if (processNotes.has(processEntry.pid)) {
      continue;
    }
    if (!ownershipProvedPids.has(processEntry.pid)) {
      continue;
    }
    const userDataDir = extractBrowserUserDataDir(processEntry.cmdline);
    if (!userDataDir || !isInsideDirectory(managedRoot, userDataDir)) {
      processNotes.set(processEntry.pid, "managed browser process");
      continue;
    }
    const resolvedUserDataDir = path.resolve(userDataDir);
    const liveSession = liveByUserDataDir.get(resolvedUserDataDir);
    if (liveSession) {
      processNotes.set(processEntry.pid, liveBrowserSessionNote(liveSession));
      continue;
    }
    if (configuredExistingSessions.has(resolvedUserDataDir)) {
      processNotes.set(processEntry.pid, "orphan, will be reaped");
    }
  }

  const diagnostics = {
    processNotes,
    payload: {
      sessions: safeSessions,
      recentReleases,
      processes: summarizeOwnedProcesses(processSnapshot, ownershipProvedPids),
    },
    hasInactiveOwnedSession: safeSessions.some(
      (session) => session.owned && session.ready && session.activeCalls === 0,
    ),
  };
  browserResourceCache = { atMs: nowMs, diagnostics };
  return diagnostics;
}
