import path from "node:path";
import { getResourceGovernorStatus, type GovernorStatus } from "../infra/resource-governor.js";
import { recordResourceEvent } from "../infra/resource-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { CONFIG_DIR } from "../utils.js";
import { isInsideDirectory, reapOrphanedBrowserProcesses } from "./chrome-mcp-orphans.js";
import {
  closeChromeMcpSessionVerified,
  listChromeMcpSessions,
  listLiveChromeMcpFootprint,
  type ChromeMcpSessionInfo,
} from "./chrome-mcp.js";
import { resolveOpenClawUserDataDir } from "./chrome.js";
import type { ResolvedBrowserConfig } from "./config.js";

export const CHROME_MCP_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const CHROME_MCP_PRESSURE_IDLE_MS = 30 * 60 * 1000;
export const CHROME_MCP_ABSOLUTE_IDLE_FLOOR_MS = 10 * 60 * 1000;

const RECENT_RELEASE_LIMIT = 20;
const RECENT_RELEASE_RETENTION_MS = 24 * 60 * 60 * 1000;
const BROWSER_RELEASE_STATE_KEY = Symbol.for("openclaw.browserSessionReleases");

export type BrowserSessionRelease = {
  atMs: number;
  profile: string;
  tier: 1 | 2;
  note: string;
};

const releaseState = resolveGlobalSingleton(BROWSER_RELEASE_STATE_KEY, () => ({
  releases: [] as BrowserSessionRelease[],
}));

export type BrowserSweepGovernorStatus = Pick<
  GovernorStatus,
  "enabled" | "mode" | "posture" | "stale"
>;

export type ChromeMcpSweepCandidates = {
  tier1: ChromeMcpSessionInfo[];
  tier2: ChromeMcpSessionInfo | null;
};

export type ChromeMcpSweepResult = {
  reapedPids: number[];
  releases: BrowserSessionRelease[];
};

export type ChromeMcpSweeper = {
  sweepNow: () => Promise<ChromeMcpSweepResult>;
  stop: () => Promise<void>;
};

export type ChromeMcpSweeperRuntime = {
  runSweep: typeof runChromeMcpSweep;
  setInterval: (callback: () => void, intervalMs: number) => NodeJS.Timeout;
  clearInterval: (timer: NodeJS.Timeout) => void;
};

export type ChromeMcpSweepOperations = {
  closeSession: typeof closeChromeMcpSessionVerified;
  getGovernorStatus: typeof getResourceGovernorStatus;
  listFootprint: typeof listLiveChromeMcpFootprint;
  listSessions: typeof listChromeMcpSessions;
  reapOrphans: typeof reapOrphanedBrowserProcesses;
  recordEvent: typeof recordResourceEvent;
};

function defaultSweepOperations(): ChromeMcpSweepOperations {
  return {
    closeSession: closeChromeMcpSessionVerified,
    getGovernorStatus: getResourceGovernorStatus,
    listFootprint: listLiveChromeMcpFootprint,
    listSessions: listChromeMcpSessions,
    reapOrphans: reapOrphanedBrowserProcesses,
    recordEvent: recordResourceEvent,
  };
}

function sessionKey(session: ChromeMcpSessionInfo): string {
  return JSON.stringify([session.profile, session.userDataDir ?? ""]);
}

function isOwnedInactiveSession(session: ChromeMcpSessionInfo, managedRoot: string): boolean {
  return (
    session.ready &&
    session.activeCalls === 0 &&
    typeof session.userDataDir === "string" &&
    isInsideDirectory(managedRoot, session.userDataDir)
  );
}

function pressureReleaseEnabled(governor: BrowserSweepGovernorStatus): boolean {
  return (
    governor.enabled &&
    governor.mode === "enforce" &&
    !governor.stale &&
    (governor.posture === "shed" || governor.posture === "halt")
  );
}

export function selectChromeMcpSweepCandidates(params: {
  sessions: ChromeMcpSessionInfo[];
  managedRoot: string;
  idleFailsafe: ResolvedBrowserConfig["idleFailsafe"];
  governor: BrowserSweepGovernorStatus;
}): ChromeMcpSweepCandidates {
  if (!params.idleFailsafe.enabled) {
    return { tier1: [], tier2: null };
  }

  const inactiveOwned = params.sessions
    .filter((session) => isOwnedInactiveSession(session, params.managedRoot))
    .toSorted((left, right) => right.idleMs - left.idleMs);
  const tier1 = inactiveOwned.filter((session) => session.idleMs >= params.idleFailsafe.idleMs);

  if (!pressureReleaseEnabled(params.governor)) {
    return { tier1, tier2: null };
  }

  const tier1Keys = new Set(tier1.map(sessionKey));
  const pressureThresholdMs = Math.max(
    CHROME_MCP_PRESSURE_IDLE_MS,
    CHROME_MCP_ABSOLUTE_IDLE_FLOOR_MS,
  );
  const tier2 =
    inactiveOwned.find(
      (session) => !tier1Keys.has(sessionKey(session)) && session.idleMs >= pressureThresholdMs,
    ) ?? null;
  return { tier1, tier2 };
}

function pruneRecentReleases(nowMs: number): void {
  const oldestAtMs = nowMs - RECENT_RELEASE_RETENTION_MS;
  releaseState.releases = releaseState.releases
    .filter((release) => release.atMs >= oldestAtMs)
    .slice(-RECENT_RELEASE_LIMIT);
}

export function listRecentBrowserSessionReleases(nowMs = Date.now()): BrowserSessionRelease[] {
  pruneRecentReleases(nowMs);
  return releaseState.releases.map((release) => ({ ...release }));
}

export function clearRecentBrowserSessionReleasesForTests(): void {
  releaseState.releases = [];
}

function recordBrowserSessionRelease(params: {
  atMs: number;
  profile: string;
  tier: 1 | 2;
  onWarn: (message: string) => void;
  recordEvent: typeof recordResourceEvent;
}): BrowserSessionRelease {
  const release: BrowserSessionRelease = {
    atMs: params.atMs,
    profile: params.profile,
    tier: params.tier,
    note: `browser session for profile ${params.profile} released; pages closed, logins kept`,
  };
  releaseState.releases.push(release);
  pruneRecentReleases(params.atMs);
  try {
    params.recordEvent("browser-session-release", { ...release });
  } catch (err) {
    params.onWarn(`Browser session release event could not be recorded: ${String(err)}`);
  }
  return release;
}

async function releaseSession(params: {
  session: ChromeMcpSessionInfo;
  tier: 1 | 2;
  atMs: number;
  onWarn: (message: string) => void;
  operations: ChromeMcpSweepOperations;
}): Promise<{ closed: boolean; release: BrowserSessionRelease | null }> {
  try {
    const result = await params.operations.closeSession(
      params.session.profile,
      params.session.userDataDir,
      {
        expectedLastUsedAtMs: params.session.lastUsedAtMs,
        requireInactive: true,
      },
    );
    if (!result.closed) {
      return { closed: false, release: null };
    }
    if (!result.ownershipProved) {
      params.onWarn(
        `Browser session for profile "${params.session.profile}" closed without proved process ownership; no release note was recorded.`,
      );
      return { closed: true, release: null };
    }
    if (result.remainingPids.length > 0) {
      params.onWarn(
        `Browser session for profile "${params.session.profile}" still has ${result.remainingPids.length} owned process(es) after verified close; no release note was recorded.`,
      );
      return { closed: true, release: null };
    }
    return {
      closed: true,
      release: recordBrowserSessionRelease({
        atMs: params.atMs,
        profile: params.session.profile,
        tier: params.tier,
        onWarn: params.onWarn,
        recordEvent: params.operations.recordEvent,
      }),
    };
  } catch (err) {
    params.onWarn(
      `Browser session release failed for profile "${params.session.profile}": ${String(err)}`,
    );
    return { closed: false, release: null };
  }
}

export async function runChromeMcpSweep(
  params: {
    resolved: ResolvedBrowserConfig;
    onWarn: (message: string) => void;
    nowMs?: number;
  },
  operations: ChromeMcpSweepOperations = defaultSweepOperations(),
): Promise<ChromeMcpSweepResult> {
  const nowMs = params.nowMs ?? Date.now();
  const managedRoot = path.join(CONFIG_DIR, "browser");
  const releases: BrowserSessionRelease[] = [];
  let reapedPids: number[] = [];

  try {
    const live = operations.listFootprint();
    const configuredOpenClawUserDataDirs = Object.entries(params.resolved.profiles)
      .filter(([, profile]) => profile.driver !== "existing-session")
      .map(([profileName, profile]) =>
        resolveOpenClawUserDataDir(profileName, profile.userDataDir),
      );
    const reaped = await operations.reapOrphans({
      managedRoot,
      excludePids: live.pids,
      excludeUserDataDirs: [...new Set([...live.userDataDirs, ...configuredOpenClawUserDataDirs])],
      onWarn: params.onWarn,
    });
    reapedPids = reaped.reaped;
    if (reapedPids.length > 0) {
      try {
        operations.recordEvent("browser-orphan-reap", {
          processCount: reapedPids.length,
        });
      } catch (err) {
        params.onWarn(`Browser orphan recovery event could not be recorded: ${String(err)}`);
      }
    }
  } catch (err) {
    params.onWarn(`Browser orphan recovery sweep failed: ${String(err)}`);
  }

  if (!params.resolved.idleFailsafe.enabled) {
    return { reapedPids, releases };
  }

  let candidates: ChromeMcpSweepCandidates;
  try {
    candidates = selectChromeMcpSweepCandidates({
      sessions: operations.listSessions(nowMs),
      managedRoot,
      idleFailsafe: params.resolved.idleFailsafe,
      governor: operations.getGovernorStatus(),
    });
  } catch (err) {
    params.onWarn(`Browser session inventory sweep failed: ${String(err)}`);
    return { reapedPids, releases };
  }

  let tier1Closed = false;
  for (const session of candidates.tier1) {
    const outcome = await releaseSession({
      session,
      tier: 1,
      atMs: nowMs,
      onWarn: params.onWarn,
      operations,
    });
    tier1Closed = tier1Closed || outcome.closed;
    if (outcome.release) {
      releases.push(outcome.release);
    }
  }

  if (reapedPids.length === 0 && !tier1Closed && candidates.tier2) {
    const outcome = await releaseSession({
      session: candidates.tier2,
      tier: 2,
      atMs: nowMs,
      onWarn: params.onWarn,
      operations,
    });
    if (outcome.release) {
      releases.push(outcome.release);
    }
  }

  return { reapedPids, releases };
}

export function startChromeMcpSweeper(
  params: {
    resolved: ResolvedBrowserConfig;
    onWarn: (message: string) => void;
  },
  runtime: ChromeMcpSweeperRuntime = {
    runSweep: runChromeMcpSweep,
    setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
    clearInterval: (timer) => clearInterval(timer),
  },
): ChromeMcpSweeper {
  let stopped = false;
  let inFlight: Promise<ChromeMcpSweepResult> | null = null;

  const sweepNow = (): Promise<ChromeMcpSweepResult> => {
    if (stopped || inFlight) {
      return Promise.resolve({ reapedPids: [], releases: [] });
    }
    const current = runtime
      .runSweep(params)
      .catch((err) => {
        params.onWarn(`Browser process lifecycle sweep failed: ${String(err)}`);
        return { reapedPids: [], releases: [] };
      })
      .finally(() => {
        if (inFlight === current) {
          inFlight = null;
        }
      });
    inFlight = current;
    return current;
  };

  const timer = runtime.setInterval(() => {
    void sweepNow();
  }, CHROME_MCP_SWEEP_INTERVAL_MS);
  timer.unref?.();

  return {
    sweepNow,
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      runtime.clearInterval(timer);
      await inFlight?.catch(() => {});
    },
  };
}
