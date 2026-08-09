import path from "node:path";
import { Type } from "@sinclair/typebox";
import {
  extractBrowserUserDataDir,
  isInsideDirectory,
  readBrowserProcessTable,
  selectOwnedBrowserProcesses,
  type BrowserProcessEntry,
} from "../../browser/chrome-mcp-orphans.js";
import {
  listRecentBrowserSessionReleases,
  type BrowserSessionRelease,
} from "../../browser/chrome-mcp-sweeper.js";
import { listChromeMcpSessions, type ChromeMcpSessionInfo } from "../../browser/chrome-mcp.js";
import { resolveBrowserConfig, resolveProfile } from "../../browser/config.js";
import { loadConfig } from "../../config/config.js";
import { getDiskTestOverrideStatus } from "../../infra/resource-disk-test-override.js";
import { getExecMemoryReservationDiagnostics } from "../../infra/resource-exec-budget.js";
import {
  getDiskSafeguardStatus,
  getResourceMonitorSnapshot,
  isResourceSnapshotStale,
  requestResourceDiskRefresh,
  type ResourceSnapshot,
} from "../../infra/resource-monitor.js";
import {
  diagnoseGatewayMemory,
  readNativeMemoryBreakdown,
  type NativeMemoryBreakdown,
} from "../../infra/resource-native-memory.js";
import { CONFIG_DIR } from "../../utils.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

// resource_status (#138): lets an agent ask "how much memory is left in my
// container?" before fanning out heavy work. Reads the resource monitor's
// in-process snapshot; read-only and cheap. Fail-open: a missing or stale
// snapshot reports monitoring as unavailable -- unknown, not healthy.

const ResourceStatusToolSchema = Type.Object({
  refresh: Type.Optional(
    Type.Boolean({
      description:
        "Take one fresh disk reading before returning. Use after cleanup while diagnosing disk pressure.",
    }),
  ),
});

const resourceStatusBrowserDeps = {
  listChromeMcpSessions,
  listRecentBrowserSessionReleases,
  loadConfig,
  readBrowserProcessTable,
};

export const __testing = {
  setBrowserDepsForTest(
    overrides: Partial<{
      listChromeMcpSessions: typeof listChromeMcpSessions;
      listRecentBrowserSessionReleases: typeof listRecentBrowserSessionReleases;
      loadConfig: typeof loadConfig;
      readBrowserProcessTable: typeof readBrowserProcessTable;
    }> | null,
  ) {
    resourceStatusBrowserDeps.listChromeMcpSessions =
      overrides?.listChromeMcpSessions ?? listChromeMcpSessions;
    resourceStatusBrowserDeps.listRecentBrowserSessionReleases =
      overrides?.listRecentBrowserSessionReleases ?? listRecentBrowserSessionReleases;
    resourceStatusBrowserDeps.loadConfig = overrides?.loadConfig ?? loadConfig;
    resourceStatusBrowserDeps.readBrowserProcessTable =
      overrides?.readBrowserProcessTable ?? readBrowserProcessTable;
  },
};

type BrowserDiagnostics = {
  processNotes: Map<number, string>;
  payload: {
    sessions: Array<{
      profile: string;
      transportPid: number | null;
      ageMs: number;
      idleMs: number;
      ready: boolean;
      activeCalls: number;
      owned: boolean;
    }>;
    recentReleases: BrowserSessionRelease[];
  };
  hasInactiveOwnedSession: boolean;
};

function liveBrowserSessionNote(session: ChromeMcpSessionInfo): string {
  return `browser session, profile ${session.profile}, idle ${Math.max(0, Math.floor(session.idleMs / 60_000))}m`;
}

function readBrowserDiagnostics(nowMs: number): BrowserDiagnostics {
  const managedRoot = path.join(CONFIG_DIR, "browser");
  let sessions: ChromeMcpSessionInfo[] = [];
  let recentReleases: BrowserSessionRelease[] = [];
  try {
    sessions = resourceStatusBrowserDeps.listChromeMcpSessions(nowMs);
  } catch {
    // Resource status stays available even when browser inventory does not.
  }
  try {
    recentReleases = resourceStatusBrowserDeps.listRecentBrowserSessionReleases(nowMs);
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

  let processes: BrowserProcessEntry[] = [];
  const configuredExistingSessions = new Set<string>();
  try {
    processes = resourceStatusBrowserDeps.readBrowserProcessTable();
    const cfg = resourceStatusBrowserDeps.loadConfig();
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
    // Attribution is deliberately best-effort and never blocks resource status.
  }

  const processByPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const ownershipProvedPids = new Set(selectOwnedBrowserProcesses({ processes, managedRoot }).reap);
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

  return {
    processNotes,
    payload: { sessions: safeSessions, recentReleases },
    hasInactiveOwnedSession: safeSessions.some(
      (session) => session.owned && session.ready && session.activeCalls === 0,
    ),
  };
}

function mib(bytes: number | null | undefined): number | null {
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? Math.round(bytes / (1024 * 1024))
    : null;
}

function execReservationPayload(nowMs: number) {
  const diagnostics = getExecMemoryReservationDiagnostics({ nowMs });
  return {
    snapshotAtMs: nowMs,
    note:
      "This is the current reservation snapshot. A later zero does not disprove an earlier " +
      "admission refusal; it can mean the competing execs have finished.",
    count: diagnostics.reservationCount,
    reservedMiB: mib(diagnostics.activeReservedBytes),
    reservations: diagnostics.reservations.map((reservation) => ({
      id: reservation.reservationId,
      state: reservation.state,
      reservedMiB: mib(reservation.reservedBytes),
      createdAtMs: reservation.createdAtMs,
      ageMs: reservation.ageMs,
      owner: {
        agentId: reservation.owner.agentId,
        pid: reservation.owner.pid,
      },
    })),
    reconciled: diagnostics.reconciliation.released,
  };
}

/**
 * The gateway's own footprint, with the interpretation attached. RSS alone has
 * twice driven a wrong root cause here, so the payload states which way to read
 * the split rather than leaving the caller to guess from numbers.
 */
function gatewayMemoryPayload(
  snapshot: ResourceSnapshot,
  readNative: () => NativeMemoryBreakdown | null = readNativeMemoryBreakdown,
) {
  const gateway = snapshot.gateway;
  if (!gateway) {
    return undefined;
  }
  // Read smaps only when it would change the answer: once off-heap dominates,
  // the arena figure decides between "retention a snapshot can name" and
  // "allocator high-water nothing can reach". Gating on pressure state instead
  // would miss the early ratchet, which runs for hours while state is still ok.
  const offHeapBytes = Math.max(
    0,
    gateway.rssBytes - gateway.heapTotalBytes - gateway.externalBytes,
  );
  const offHeapDominates = gateway.rssBytes > 0 && offHeapBytes / gateway.rssBytes >= 0.5;
  const native = offHeapDominates || snapshot.state !== "ok" ? readNative() : null;
  // `diagnosis` is the only voice that gives advice. An earlier version also
  // emitted a composition note, which on a healthy gateway read "most of this
  // is live JS objects, so it is retention: debug.heapsnapshot will name the
  // retainer" beside a verdict of "no action needed" -- two contradictory
  // instructions, one of them the exact trap the diagnosis exists to prevent.
  const diagnosis = diagnoseGatewayMemory({
    gateway,
    native,
    containerLimitBytes: snapshot.memory.limitBytes,
  });
  return {
    diagnosis: {
      verdict: diagnosis.verdict,
      headline: diagnosis.headline,
      nextStep: diagnosis.nextStep,
      shedableByAgent: diagnosis.shedableByAgent,
    },
    native: native
      ? {
          mainArenaMiB: mib(native.mainArenaBytes),
          largestAnonRegionMiB: mib(native.largestAnonBytes),
          totalAnonMiB: mib(native.totalAnonBytes),
          largeAnonRegions: native.largeAnonRegions,
        }
      : undefined,
    rssMiB: mib(gateway.rssBytes),
    heapUsedMiB: mib(gateway.heapUsedBytes),
    heapTotalMiB: mib(gateway.heapTotalBytes),
    externalMiB: mib(gateway.externalBytes),
    arrayBuffersMiB: mib(gateway.arrayBuffersBytes),
    heapLimitMiB: mib(gateway.heapLimitBytes),
    percentOfContainerLimit:
      typeof snapshot.memory.limitBytes === "number" && snapshot.memory.limitBytes > 0
        ? Math.round((gateway.rssBytes / snapshot.memory.limitBytes) * 100)
        : null,
  };
}

function recommendationFor(
  snapshot: ResourceSnapshot,
  hasInactiveOwnedBrowserSession: boolean,
): string {
  const top = snapshot.topProcesses[0];
  // When the gateway is itself the largest consumer, "stop the heaviest
  // process" is not an action any agent can take, and shedding agent work will
  // not recover the memory. Say so instead of implying the workload is at fault.
  const topNote = !top
    ? ""
    : top.pid === process.pid
      ? ` Largest consumer: ${top.name} (pid ${top.pid}, ${mib(top.rssBytes)} MiB) — that is Easy` +
        " itself, so shedding agent work will not reclaim it. See gatewayMemory, and report it" +
        " rather than retrying."
      : ` Largest consumer: ${top.name} (pid ${top.pid}, ${mib(top.rssBytes)} MiB).`;
  const browserNote = hasInactiveOwnedBrowserSession
    ? " An inactive owned browser session may be the cheapest load to release; inspect browser.sessions."
    : "";
  switch (snapshot.state) {
    case "critical":
      return (
        "Memory is critically low. Do not spawn subagents or start new background work; finish or " +
        "checkpoint what is running, and consider pausing jobs or stopping the heaviest background process." +
        topNote +
        browserNote
      );
    case "high":
      return (
        "Memory is high. Avoid spawning subagents or launching memory-heavy commands; prefer finishing " +
        "current work over starting more, and stagger anything that must run." +
        topNote +
        browserNote
      );
    case "elevated":
      return (
        "Memory is elevated but workable. Prefer sequential over parallel for heavy work and re-check " +
        "before large fan-outs." +
        topNote
      );
    default:
      // The primary recommendation reads as the overall verdict, so it must
      // not declare everything healthy while the disk field disagrees.
      return diskRecommendationFor(snapshot)
        ? "Memory is healthy, but disk needs attention — see diskRecommendation."
        : "Resources are healthy; no restrictions needed.";
  }
}

function diskRecommendationFor(snapshot: ResourceSnapshot): string | undefined {
  const disk = snapshot.disk;
  if (!disk) {
    return undefined;
  }
  const biggest = disk.attribution?.[0];
  const biggestNote = biggest
    ? ` Largest consumer: ${biggest.label} (${mib(biggest.bytes)} MiB).`
    : "";
  switch (disk.state) {
    case "critical":
      return (
        "Disk space is critically low. Do not write large files or download media; free space first " +
        "(prune caches, old logs, temporary files — the resource-guard skill has the playbook)." +
        biggestNote
      );
    case "high":
      return (
        "Disk space is running low. Prefer cleanup over new large writes and avoid generating big files." +
        biggestNote
      );
    case "elevated":
      return "Disk usage is elevated but workable. Avoid unnecessary large writes." + biggestNote;
    default:
      return undefined;
  }
}

export function buildResourceStatusPayload(nowMs = Date.now()): Record<string, unknown> {
  const snapshot = getResourceMonitorSnapshot();
  const diskSafeguard = getDiskSafeguardStatus();
  const diskTestOverride = getDiskTestOverrideStatus();
  const execReservations = execReservationPayload(nowMs);
  const browser = readBrowserDiagnostics(nowMs);
  if (!snapshot) {
    return {
      available: false,
      diskSafeguard,
      diskTestOverride,
      execReservations,
      browser: browser.payload,
      note:
        "Resource monitoring is not available (no snapshot). The monitor may be disabled. " +
        "Treat resources as unknown, not as healthy.",
    };
  }
  const stale = isResourceSnapshotStale(snapshot, nowMs);
  return {
    available: true,
    stale,
    staleNote: stale
      ? "Snapshot is stale (monitor stopped or wedged). Treat resources as unknown, not as healthy."
      : undefined,
    ageMs: nowMs - snapshot.atMs,
    state: snapshot.state,
    memory: {
      usedMiB: mib(snapshot.memory.workingSetBytes),
      limitMiB: mib(snapshot.memory.limitBytes),
      percentOfLimit:
        typeof snapshot.memory.fraction === "number"
          ? Math.round(snapshot.memory.fraction * 100)
          : null,
    },
    cpu: snapshot.cpu,
    activity: snapshot.activity,
    projectedMsToLimit: snapshot.projectedMsToLimit,
    topProcesses: snapshot.topProcesses.map((p) => ({
      pid: p.pid,
      name: p.name,
      rssMiB: mib(p.rssBytes),
      note: browser.processNotes.get(p.pid),
    })),
    browser: browser.payload,
    gatewayMemory: gatewayMemoryPayload(snapshot),
    disk: snapshot.disk
      ? {
          state: snapshot.disk.state,
          ageMs: nowMs - snapshot.disk.atMs,
          percentUsed:
            typeof snapshot.disk.fraction === "number"
              ? Math.round(snapshot.disk.fraction * 100)
              : null,
          mounts: snapshot.disk.mounts.map((m) => ({
            label: m.label,
            path: m.path,
            totalMiB: mib(m.totalBytes),
            freeMiB: mib(m.freeBytes),
            percentUsed: Math.round(m.fraction * 100),
          })),
          attribution: snapshot.disk.attribution?.map((entry) => ({
            label: entry.label,
            sizeMiB: mib(entry.bytes),
            truncated: entry.truncated || undefined,
          })),
        }
      : undefined,
    diskSafeguard,
    diskTestOverride,
    execReservations,
    recommendation: stale
      ? undefined
      : recommendationFor(snapshot, browser.hasInactiveOwnedSession),
    diskRecommendation: stale ? undefined : diskRecommendationFor(snapshot),
  };
}

export function createResourceStatusTool(): AnyAgentTool {
  return {
    label: "Resource status",
    name: "resource_status",
    description:
      "Read the container's current resource envelope: memory used vs the real container limit " +
      "(cgroup-aware), pressure state (ok/elevated/high/critical), CPU usage and throttling, activity " +
      "counters, the largest processes by memory, and disk usage on the watched mounts (with a " +
      "breakdown of what is taking the space), plus Easy's own memory split into live JS heap versus " +
      "off-heap and reservation, so a large gateway footprint can be told apart from a heavy workload. " +
      "Includes ownership-proved browser notes beside matching top processes, safe tracked-session " +
      "summaries, and recent automatic browser releases. " +
      "Pass refresh=true to take a fresh disk reading after " +
      "cleanup; ordinary reads use the cached monitor value and are cheap. Check it before spawning " +
      "subagents, starting parallel jobs, or running memory-heavy commands (transcription, video, large " +
      "builds), and whenever the system warns about memory or disk pressure. Includes active protected " +
      "exec reservations with their safe ownership diagnostics, plus a plain recommendation for the " +
      "current level. Reservation data is a current snapshot; a later zero can mean earlier contention " +
      "has already cleared.",
    parameters: ResourceStatusToolSchema,
    execute: async (_toolCallId, args) => {
      if ((args as { refresh?: boolean }).refresh === true) {
        await requestResourceDiskRefresh();
      }
      return jsonResult(buildResourceStatusPayload());
    },
  };
}
