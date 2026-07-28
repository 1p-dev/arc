import { Type } from "@sinclair/typebox";
import { getDiskTestOverrideStatus } from "../../infra/resource-disk-test-override.js";
import { getExecMemoryReservationDiagnostics } from "../../infra/resource-exec-budget.js";
import {
  getDiskSafeguardStatus,
  getResourceMonitorSnapshot,
  isResourceSnapshotStale,
  requestResourceDiskRefresh,
  type ResourceSnapshot,
} from "../../infra/resource-monitor.js";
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

function recommendationFor(snapshot: ResourceSnapshot): string {
  const top = snapshot.topProcesses[0];
  const topNote = top
    ? ` Largest consumer: ${top.name} (pid ${top.pid}, ${mib(top.rssBytes)} MiB).`
    : "";
  switch (snapshot.state) {
    case "critical":
      return (
        "Memory is critically low. Do not spawn subagents or start new background work; finish or " +
        "checkpoint what is running, and consider pausing jobs or stopping the heaviest background process." +
        topNote
      );
    case "high":
      return (
        "Memory is high. Avoid spawning subagents or launching memory-heavy commands; prefer finishing " +
        "current work over starting more, and stagger anything that must run." +
        topNote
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
  if (!snapshot) {
    return {
      available: false,
      diskSafeguard,
      diskTestOverride,
      execReservations,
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
    })),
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
    recommendation: stale ? undefined : recommendationFor(snapshot),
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
      "breakdown of what is taking the space). Pass refresh=true to take a fresh disk reading after " +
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
