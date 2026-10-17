import { resolvePlayerOneManagedBrowserRoots } from "../canon/paths.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { getResourceGovernorStatus, type GovernorStatus } from "../infra/resource-governor.js";
import { recordResourceEvent } from "../infra/resource-store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isInsideManagedBrowserRoots, reapOrphanedBrowserProcesses } from "./chrome-mcp-orphans.js";
import {
  closeChromeMcpSessionVerified,
  listChromeMcpSessions,
  listLiveChromeMcpFootprint,
  type ChromeMcpSessionInfo,
} from "./chrome-mcp.js";
import { resolvePlayerOneUserDataDir } from "./chrome.js";
import type { ResolvedBrowserConfig } from "./config.js";
import type {
  NativeBrowserRuntimeInfo,
  StopIdleBrowserOptions,
  StopIdleBrowserResult,
} from "./server-context.types.js";

export const CHROME_MCP_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
/** The sweep's job on the maintenance scheduler of the process hosting the browser runtime (#13). */
export const CHROME_MCP_SWEEP_JOB = "chrome-mcp-sweep";
export const CHROME_MCP_PRESSURE_IDLE_MS = 30 * 60 * 1000;
export const CHROME_MCP_ABSOLUTE_IDLE_FLOOR_MS = 10 * 60 * 1000;

const RECENT_RELEASE_LIMIT = 20;
const RECENT_RELEASE_RETENTION_MS = 24 * 60 * 60 * 1000;
const BROWSER_RELEASE_STATE_KEY = Symbol.for("player-one.browserSessionReleases");

export type BrowserSessionRelease = {
  atMs: number;
  profile: string;
  tier: 1 | 2;
  note: string;
};

const releaseState = resolveGlobalSingleton(BROWSER_RELEASE_STATE_KEY, () => ({
  releases: [] as BrowserSessionRelease[],
}));

/**
 * The sweep's one job on the maintenance scheduler and the sweeper it runs.
 * The browser runtime builds a new sweeper each time it is created, so the job
 * calls whichever sweeper is active rather than holding one: the last started
 * and not stopped since. Stopping the active sweeper takes the job off.
 */
type SweepJobSlot = {
  active: ChromeMcpSweeper | null;
  unregister: (() => void) | null;
};

const SWEEP_JOB_KEY = Symbol.for("player-one.browser.chrome-mcp-sweep-job");

function sweepJobSlot(): SweepJobSlot {
  return resolveGlobalSingleton<SweepJobSlot>(SWEEP_JOB_KEY, () => ({ active: null, unregister: null }));
}

export type BrowserSweepGovernorStatus = Pick<GovernorStatus, "enabled" | "mode" | "posture" | "stale">;

export type ChromeMcpSweepCandidates = {
  tier1: ChromeMcpSessionInfo[];
  tier2: ChromeMcpSessionInfo | null;
};

export type NativeBrowserSweepCandidates = {
  tier1: NativeBrowserRuntimeInfo[];
  tier2: NativeBrowserRuntimeInfo | null;
};

/**
 * The managed player-one-driver browsers the control server owns (#621), supplied
 * by the browser runtime that starts the sweeper. A sweep without them only
 * knows the chrome-mcp cache, which is what #335 built and all it covered.
 */
export type NativeBrowserSweepOperations = {
  listRuntimes: (nowMs: number) => NativeBrowserRuntimeInfo[];
  stopRuntime: (profile: string, options: StopIdleBrowserOptions) => Promise<StopIdleBrowserResult>;
};

export type ChromeMcpSweepParams = {
  resolved: ResolvedBrowserConfig;
  onWarn: (message: string) => void;
  nowMs?: number;
  /**
   * The live browser config, read again each tick, so a `browser.idleFailsafe`
   * edit takes effect at the next sweep rather than the next runtime restart.
   */
  getResolved?: () => ResolvedBrowserConfig;
  nativeRuntimes?: NativeBrowserSweepOperations;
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

function isOwnedInactiveSession(session: ChromeMcpSessionInfo, managedRoots: readonly string[]): boolean {
  return (
    session.ready &&
    session.activeCalls === 0 &&
    typeof session.userDataDir === "string" &&
    isInsideManagedBrowserRoots(managedRoots, session.userDataDir)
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

type IdleTierPolicy = {
  idleFailsafe: ResolvedBrowserConfig["idleFailsafe"];
  governor: BrowserSweepGovernorStatus;
};

/**
 * The tiering both inventories share: Tier 1 is everything past the idle
 * failsafe; Tier 2 is the single longest-idle entry past the pressure band, and
 * only while the governor is enforcing shed or halt.
 */
function selectIdleTiers<T extends { idleMs: number }>(
  releasable: T[],
  keyOf: (item: T) => string,
  policy: IdleTierPolicy,
): { tier1: T[]; tier2: T | null } {
  if (!policy.idleFailsafe.enabled) {
    return { tier1: [], tier2: null };
  }

  const byIdle = releasable.toSorted((left, right) => right.idleMs - left.idleMs);
  const tier1 = byIdle.filter((item) => item.idleMs >= policy.idleFailsafe.idleMs);

  if (!pressureReleaseEnabled(policy.governor)) {
    return { tier1, tier2: null };
  }

  const tier1Keys = new Set(tier1.map(keyOf));
  const pressureThresholdMs = Math.max(CHROME_MCP_PRESSURE_IDLE_MS, CHROME_MCP_ABSOLUTE_IDLE_FLOOR_MS);
  const tier2 = byIdle.find((item) => !tier1Keys.has(keyOf(item)) && item.idleMs >= pressureThresholdMs) ?? null;
  return { tier1, tier2 };
}

export function selectChromeMcpSweepCandidates(params: {
  sessions: ChromeMcpSessionInfo[];
  managedRoots: readonly string[];
  idleFailsafe: ResolvedBrowserConfig["idleFailsafe"];
  governor: BrowserSweepGovernorStatus;
}): ChromeMcpSweepCandidates {
  return selectIdleTiers(
    params.sessions.filter((session) => isOwnedInactiveSession(session, params.managedRoots)),
    sessionKey,
    params,
  );
}

function isReleasableNativeRuntime(runtime: NativeBrowserRuntimeInfo, managedRoots: readonly string[]): boolean {
  return (
    runtime.activeCalls === 0 &&
    !runtime.visualBackend &&
    isInsideManagedBrowserRoots(managedRoots, runtime.userDataDir)
  );
}

/**
 * The managed player-one-driver browser gets the same two tiers as a chrome-mcp
 * session (#621). It is never a candidate while an agent call is in flight or a
 * person can see it, and ownership is the same directory proof.
 */
export function selectNativeBrowserSweepCandidates(params: {
  runtimes: NativeBrowserRuntimeInfo[];
  managedRoots: readonly string[];
  idleFailsafe: ResolvedBrowserConfig["idleFailsafe"];
  governor: BrowserSweepGovernorStatus;
}): NativeBrowserSweepCandidates {
  return selectIdleTiers(
    params.runtimes.filter((runtime) => isReleasableNativeRuntime(runtime, params.managedRoots)),
    (runtime) => runtime.profile,
    params,
  );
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
  note?: string;
  onWarn: (message: string) => void;
  recordEvent: typeof recordResourceEvent;
}): BrowserSessionRelease {
  const release: BrowserSessionRelease = {
    atMs: params.atMs,
    profile: params.profile,
    tier: params.tier,
    note: params.note ?? `browser session for profile ${params.profile} released; pages closed, logins kept`,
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
    const result = await params.operations.closeSession(params.session.profile, params.session.userDataDir, {
      expectedLastUsedAtMs: params.session.lastUsedAtMs,
      requireInactive: true,
    });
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
    params.onWarn(`Browser session release failed for profile "${params.session.profile}": ${String(err)}`);
    return { closed: false, release: null };
  }
}

export function managedBrowserReleaseNote(profile: string): string {
  return `managed browser for profile ${profile} stopped after idle; tabs closed, logins kept, relaunches on the next browser call`;
}

async function releaseNativeRuntime(params: {
  runtime: NativeBrowserRuntimeInfo;
  tier: 1 | 2;
  atMs: number;
  onWarn: (message: string) => void;
  nativeRuntimes: NativeBrowserSweepOperations;
  recordEvent: typeof recordResourceEvent;
}): Promise<{ closed: boolean; release: BrowserSessionRelease | null }> {
  try {
    // The guards run again inside the stop, against the live runtime record: the
    // browser must still be the one inventoried, untouched since, with no agent
    // call in flight and nobody watching it.
    const result = await params.nativeRuntimes.stopRuntime(params.runtime.profile, {
      expectedPid: params.runtime.pid,
      expectedLastUsedAtMs: params.runtime.lastUsedAtMs,
      requireInactive: true,
      reason: params.tier === 1 ? "idle-failsafe" : "memory-pressure",
    });
    if (!result.stopped) {
      return { closed: false, release: null };
    }
    return {
      closed: true,
      release: recordBrowserSessionRelease({
        atMs: params.atMs,
        profile: params.runtime.profile,
        tier: params.tier,
        note: managedBrowserReleaseNote(params.runtime.profile),
        onWarn: params.onWarn,
        recordEvent: params.recordEvent,
      }),
    };
  } catch (err) {
    params.onWarn(`Managed browser idle stop failed for profile "${params.runtime.profile}": ${String(err)}`);
    return { closed: false, release: null };
  }
}

export async function runChromeMcpSweep(
  params: ChromeMcpSweepParams,
  operations: ChromeMcpSweepOperations = defaultSweepOperations(),
): Promise<ChromeMcpSweepResult> {
  const nowMs = params.nowMs ?? Date.now();
  // Both roots on a k8s tenant: the default profile's browser sits under the
  // config home and every other managed profile's under the state dir.
  const managedRoots = resolvePlayerOneManagedBrowserRoots();
  const releases: BrowserSessionRelease[] = [];
  let reapedPids: number[] = [];
  let resolved = params.resolved;
  if (params.getResolved) {
    try {
      resolved = params.getResolved();
    } catch (err) {
      params.onWarn(`Browser lifecycle sweep is using its last known config: ${String(err)}`);
    }
  }

  try {
    const live = operations.listFootprint();
    const configuredPlayerOneUserDataDirs = Object.entries(resolved.profiles)
      .filter(([, profile]) => profile.driver !== "existing-session")
      .map(([profileName, profile]) => resolvePlayerOneUserDataDir(profileName, profile.userDataDir));
    const reaped = await operations.reapOrphans({
      managedRoots,
      excludePids: live.pids,
      excludeUserDataDirs: [...new Set([...live.userDataDirs, ...configuredPlayerOneUserDataDirs])],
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

  if (!resolved.idleFailsafe.enabled) {
    return { reapedPids, releases };
  }

  const nativeRuntimes = params.nativeRuntimes;
  let candidates: ChromeMcpSweepCandidates;
  let nativeCandidates: NativeBrowserSweepCandidates = { tier1: [], tier2: null };
  try {
    const governor = operations.getGovernorStatus();
    candidates = selectChromeMcpSweepCandidates({
      sessions: operations.listSessions(nowMs),
      managedRoots,
      idleFailsafe: resolved.idleFailsafe,
      governor,
    });
    if (nativeRuntimes) {
      nativeCandidates = selectNativeBrowserSweepCandidates({
        runtimes: nativeRuntimes.listRuntimes(nowMs),
        managedRoots,
        idleFailsafe: resolved.idleFailsafe,
        governor,
      });
    }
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

  if (nativeRuntimes) {
    for (const runtime of nativeCandidates.tier1) {
      const outcome = await releaseNativeRuntime({
        runtime,
        tier: 1,
        atMs: nowMs,
        onWarn: params.onWarn,
        nativeRuntimes,
        recordEvent: operations.recordEvent,
      });
      tier1Closed = tier1Closed || outcome.closed;
      if (outcome.release) {
        releases.push(outcome.release);
      }
    }
  }

  if (reapedPids.length === 0 && !tier1Closed) {
    // One Tier 2 release per tick, the longest idle of either kind, then a fresh
    // pressure reading before the next.
    const nativeTier2 = nativeRuntimes ? nativeCandidates.tier2 : null;
    if (nativeRuntimes && nativeTier2 && (!candidates.tier2 || nativeTier2.idleMs >= candidates.tier2.idleMs)) {
      const outcome = await releaseNativeRuntime({
        runtime: nativeTier2,
        tier: 2,
        atMs: nowMs,
        onWarn: params.onWarn,
        nativeRuntimes,
        recordEvent: operations.recordEvent,
      });
      if (outcome.release) {
        releases.push(outcome.release);
      }
    } else if (candidates.tier2) {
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
  }

  return { reapedPids, releases };
}

/**
 * Starts a sweeper and makes it the active one. Its sweeps run as the
 * `chrome-mcp-sweep` job on the maintenance scheduler of the process hosting
 * the browser runtime (#13), the gateway's or the node host's: every five
 * minutes, the first five minutes after the job is registered, and never in
 * the same tick as another maintenance job. A sweeper started while another is
 * active takes over the job that one registered.
 */
export function startChromeMcpSweeper(
  params: Omit<ChromeMcpSweepParams, "nowMs">,
  runtime: ChromeMcpSweeperRuntime = { runSweep: runChromeMcpSweep },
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

  const slot = sweepJobSlot();
  const sweeper: ChromeMcpSweeper = {
    sweepNow,
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      if (slot.active === sweeper) {
        slot.active = null;
        slot.unregister?.();
        slot.unregister = null;
      }
      await inFlight?.catch(() => {});
    },
  };
  slot.active = sweeper;
  if (!slot.unregister) {
    // The browser runtime starts the sweeper: a refused registration costs the
    // cadence and is reported, and sweepNow still works.
    try {
      slot.unregister = registerMaintenanceJob({
        name: CHROME_MCP_SWEEP_JOB,
        label: "Browser cleanup",
        description: "Closes browsers left running without an owner, and ones that have sat idle for too long.",
        intervalMs: CHROME_MCP_SWEEP_INTERVAL_MS,
        // Does nothing when no sweeper is active, or the active one is mid-sweep.
        run: () => slot.active?.sweepNow(),
      });
    } catch (err) {
      params.onWarn(`Browser process lifecycle sweep is not scheduled: ${String(err)}`);
    }
  }
  return sweeper;
}
