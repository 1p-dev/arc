import { Type } from "@sinclair/typebox";
import { readBrowserResourceDiagnosticsWithRuntime } from "../../browser/resource-diagnostics-runtime.js";
import {
  __testing as browserResourceDiagnosticsTesting,
  readBrowserResourceDiagnostics,
  type BrowserResourceDiagnostics,
  type BrowserResourceDiagnosticsDepsOverrides,
} from "../../browser/resource-diagnostics.js";
import { getDiskTestOverrideStatus } from "../../infra/resource-disk-test-override.js";
import {
  diskAttributionCoverage,
  diskMountAttribution,
  diskRowSizeText,
  diskUnmeasuredText,
  type DiskSnapshot,
} from "../../infra/resource-disk.js";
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
import { getTurnBudgetSnapshot, summariseTurnBudget } from "../../process/turn-budget.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

/**
 * Turn-budget section (#223): the global concurrency cap, live executing
 * counts, active holds, and each queued turn with its dispatch position.
 * Session keys are omitted — run/lane identity is enough for an agent to
 * recognise its own queued work without leaking other sessions' names.
 */
function turnBudgetPayload(nowMs: number) {
  const snapshot = getTurnBudgetSnapshot();
  const summary = summariseTurnBudget(snapshot);
  return {
    mode: summary.mode,
    budget: snapshot.budget,
    budgetNote:
      snapshot.budget === null
        ? "No global turn budget on this box (no CPU limit or large allocation); lane widths are the only bound."
        : snapshot.mode === "global"
          ? "The one turn limit: turns of every kind running at once are capped here. Excess work waits, the operator's messages first, then chat, then background work, and runs when a slot frees. Queued work is never dropped."
          : "Concurrently-executing turn loops are capped at this budget; excess work queues FIFO and runs when a slot frees. Queued work is never dropped.",
    full: summary.full,
    waitingCounts: summary.waiting,
    // What new agent work would wait behind: everything already waiting for a
    // slot, since an agent's turn never jumps the queue.
    newWorkWouldWait:
      snapshot.budget !== null && (summary.waiting.total > 0 || snapshot.executing.total >= snapshot.budget),
    reservedInteractive: snapshot.reservedInteractive,
    executing: snapshot.executing,
    backgroundHeld: snapshot.backgroundHeld,
    holds: snapshot.holds.map((hold) => ({
      key: hold.key,
      reason: hold.reason,
      heldForMs: nowMs - hold.sinceMs,
    })),
    queued: snapshot.waiting.map((waiter) => ({
      position: waiter.position,
      class: waiter.class,
      lane: waiter.lane,
      runId: waiter.runId,
      waitedMs: nowMs - waiter.enqueuedAtMs,
      priority: waiter.priority,
      operator: waiter.operator,
    })),
  };
}

// resource_status (#138): lets an agent ask "how much memory is left in my
// container?" before fanning out heavy work. Reads the resource monitor's
// in-process snapshot; read-only and cheap. Fail-open: a missing or stale
// snapshot reports monitoring as unavailable -- unknown, not healthy.

const ResourceStatusToolSchema = Type.Object({
  refresh: Type.Optional(
    Type.Boolean({
      description: "Take one fresh disk reading before returning. Use after cleanup while diagnosing disk pressure.",
    }),
  ),
});

// oxlint-disable-next-line no-underscore-dangle -- Existing test-only compatibility seam.
export const __testing = {
  setBrowserDepsForTest(overrides: BrowserResourceDiagnosticsDepsOverrides | null) {
    browserResourceDiagnosticsTesting.setDepsForTest(overrides);
  },
};

function mib(bytes: number | null | undefined): number | null {
  return typeof bytes === "number" && Number.isFinite(bytes) ? Math.round(bytes / (1024 * 1024)) : null;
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
 * The runtime's own footprint, with the interpretation attached. RSS alone has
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
  const offHeapBytes = Math.max(0, gateway.rssBytes - gateway.heapTotalBytes - gateway.externalBytes);
  const offHeapDominates = gateway.rssBytes > 0 && offHeapBytes / gateway.rssBytes >= 0.5;
  const native = offHeapDominates || snapshot.state !== "ok" ? readNative() : null;
  // `diagnosis` is the only voice that gives advice. An earlier version also
  // emitted a composition note, which on a healthy runtime read "most of this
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

function recommendationFor(snapshot: ResourceSnapshot, hasInactiveOwnedBrowserSession: boolean): string {
  const top = snapshot.topProcesses[0];
  // When the runtime is itself the largest consumer, "stop the heaviest
  // process" is not an action any agent can take, and shedding agent work will
  // not recover the memory. Say so instead of implying the workload is at fault.
  const topNote = !top
    ? ""
    : top.pid === process.pid
      ? ` Largest consumer: ${top.name} (pid ${top.pid}, ${mib(top.rssBytes)} MiB) — that is Arc` +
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

function mibText(bytes: number): string {
  return `${mib(bytes)} MiB`;
}

/**
 * The disk recommendation's consumer clause. The attribution walk is bounded
 * (#918), so a row may be a floor and the rows may leave most of the used space
 * unmeasured. "Largest consumer" is said only when neither is true; otherwise
 * the clause names the largest MEASURED row, states the unmeasured remainder,
 * and sends the agent to a targeted du before it acts on either.
 */
function diskConsumerNote(disk: DiskSnapshot): string {
  const coverage = diskAttributionCoverage(disk.mounts, disk.attribution);
  if (!coverage) {
    return "";
  }
  const { largest } = coverage;
  if (coverage.conclusive) {
    return ` Largest consumer: ${largest.label} (${mibText(largest.bytes)}).`;
  }
  const size = `${diskRowSizeText(largest, mibText)}${coverage.scanComplete ? "" : ", scan incomplete"}`;
  const unmeasured = diskUnmeasuredText(coverage, mibText);
  return (
    ` Largest measured: ${largest.label} (${size});` +
    `${unmeasured ? ` ${unmeasured};` : ""} confirm with a targeted du before acting on these figures.`
  );
}

function diskRecommendationFor(snapshot: ResourceSnapshot): string | undefined {
  const disk = snapshot.disk;
  if (!disk) {
    return undefined;
  }
  const biggestNote = diskConsumerNote(disk);
  switch (disk.state) {
    case "critical":
      return (
        "Disk space is critically low. Do not write large files or download media; free space first " +
        "(prune caches, old logs, temporary files — the resource-guard skill has the playbook)." +
        biggestNote
      );
    case "high":
      return (
        "Disk space is running low. Prefer cleanup over new large writes and avoid generating big files." + biggestNote
      );
    case "elevated":
      return "Disk usage is elevated but workable. Avoid unnecessary large writes." + biggestNote;
    default:
      return undefined;
  }
}

/**
 * The disk section. The attribution rows come from a bounded walk (#918), so
 * each mount states what its rows cover and what they leave unmeasured, and a
 * row the walk did not finish says it is a floor. The coverage fields appear
 * only once attribution has run: before that nothing was measured, and a
 * `scanComplete: true` over zero rows would be a claim with nothing under it.
 */
function diskPayload(disk: DiskSnapshot, nowMs: number) {
  const coverage = disk.attribution !== undefined ? diskMountAttribution(disk.mounts, disk.attribution) : undefined;
  return {
    state: disk.state,
    ageMs: nowMs - disk.atMs,
    // Attribution is cached for up to half an hour while statfs is fresh, so
    // the remainder compares a current used figure with an older walk.
    attributionAgeMs: typeof disk.attributionAtMs === "number" ? nowMs - disk.attributionAtMs : undefined,
    percentUsed: typeof disk.fraction === "number" ? Math.round(disk.fraction * 100) : null,
    mounts: disk.mounts.map((m, index) => {
      const covered = coverage?.[index];
      return {
        label: m.label,
        path: m.path,
        totalMiB: mib(m.totalBytes),
        // Dropped by aaa4a3691's reshaping and missed until the 0.3.229
        // shakedown (A3): the health lane reads used + free against total.
        usedMiB: mib(Math.max(0, m.totalBytes - m.freeBytes)),
        freeMiB: mib(m.freeBytes),
        percentUsed: Math.round(m.fraction * 100),
        ...(covered
          ? {
              attributedMiB: mib(covered.attributedBytes),
              unmeasuredMiB: mib(covered.unmeasuredBytes),
              scanComplete: covered.scanComplete,
            }
          : {}),
      };
    }),
    attribution: disk.attribution?.map((entry) => ({
      label: entry.label,
      sizeMiB: mib(entry.bytes),
      truncated: entry.truncated || undefined,
      // The plain reading of `truncated`: sizeMiB is a floor, not the size.
      atLeast: entry.truncated || undefined,
      unreadable: entry.unreadable === true || undefined,
    })),
  };
}

export function buildResourceStatusPayload(
  nowMs = Date.now(),
  browser: BrowserResourceDiagnostics = readBrowserResourceDiagnostics(nowMs, { fresh: true }),
): Record<string, unknown> {
  const snapshot = getResourceMonitorSnapshot();
  const diskSafeguard = getDiskSafeguardStatus();
  const diskTestOverride = getDiskTestOverrideStatus();
  const execReservations = execReservationPayload(nowMs);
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
      // `percentOfLimit` is the container limit's, and it is what the pressure
      // state was decided on. The ceiling is what the machine can honour and
      // what command admission is working to; it is named only when the two
      // differ, so an agent is not left to reconcile a refusal against a
      // percentage that looks healthy.
      ...(typeof snapshot.memory.ceilingBytes === "number" &&
      typeof snapshot.memory.limitBytes === "number" &&
      snapshot.memory.ceilingBytes < snapshot.memory.limitBytes
        ? {
            ceilingMiB: mib(snapshot.memory.ceilingBytes),
            ...(typeof snapshot.memory.requestBytes === "number" &&
            snapshot.memory.workingSetBytes > snapshot.memory.requestBytes
              ? {
                  guaranteedMiB: mib(snapshot.memory.requestBytes),
                  aboveGuaranteedMiB: mib(snapshot.memory.workingSetBytes - snapshot.memory.requestBytes),
                }
              : {}),
            ceilingNote:
              "The machine cannot honour the container limit today, so command admission is working to this" +
              " ceiling and may refuse a command the limit alone would allow. Usage above the guaranteed share" +
              " is what a host sheds first. Shedding agent work is the only lever here; the container limit is not.",
          }
        : {}),
      percentOfLimit: typeof snapshot.memory.fraction === "number" ? Math.round(snapshot.memory.fraction * 100) : null,
    },
    cpu: snapshot.cpu,
    activity: snapshot.activity,
    // Global turn budget (#223): how many turn loops may execute at once,
    // what is running now, and every held/queued turn with its position.
    turns: turnBudgetPayload(nowMs),
    projectedMsToLimit: snapshot.projectedMsToLimit,
    topProcesses: snapshot.topProcesses.map((p) => ({
      pid: p.pid,
      name: p.name,
      rssMiB: mib(p.rssBytes),
      note: browser.processNotes.get(p.pid),
    })),
    browser: browser.payload,
    gatewayMemory: gatewayMemoryPayload(snapshot),
    disk: snapshot.disk ? diskPayload(snapshot.disk, nowMs) : undefined,
    diskSafeguard,
    diskTestOverride,
    execReservations,
    recommendation: stale ? undefined : recommendationFor(snapshot, browser.hasInactiveOwnedSession),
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
      "counters, the largest processes by memory, and disk usage on the watched mounts with a " +
      "breakdown of what is taking the space. That breakdown comes from a bounded scan, so it can be " +
      "partial: each mount reports attributedMiB, unmeasuredMiB (used space no row accounts for) and " +
      "scanComplete, a row marked atLeast is a floor rather than its size, an unreadable row could not " +
      "be measured at all, and attributionAgeMs says how old the scan is. Confirm a large or incomplete " +
      "figure with a targeted du before acting on it. Also includes Arc's own memory split into live JS heap versus " +
      "off-heap and reservation, so a large gateway footprint can be told apart from a heavy workload. " +
      "Includes managed browser runtime and tab summaries, ownership-proved notes beside matching top " +
      "processes, a private-memory and process-count aggregate, safe tracked-session summaries, and recent " +
      "automatic browser releases. " +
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
      const nowMs = Date.now();
      // An explicit agent check is commonly used immediately after browser
      // cleanup, so verify the process inventory afresh while enriching it
      // with the already-running browser control service's live tab count.
      const browser = await readBrowserResourceDiagnosticsWithRuntime(nowMs, { fresh: true });
      return jsonResult(buildResourceStatusPayload(nowMs, browser));
    },
  };
}
