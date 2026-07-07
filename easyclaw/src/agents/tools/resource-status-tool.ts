import { Type } from "@sinclair/typebox";
import {
  getResourceMonitorSnapshot,
  isResourceSnapshotStale,
  type ResourceSnapshot,
} from "../../infra/resource-monitor.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult } from "./common.js";

// resource_status (#138): lets an agent ask "how much memory is left in my
// container?" before fanning out heavy work. Reads the resource monitor's
// in-process snapshot; read-only and cheap. Fail-open: a missing or stale
// snapshot reports monitoring as unavailable -- unknown, not healthy.

const ResourceStatusToolSchema = Type.Object({});

function mib(bytes: number | null | undefined): number | null {
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? Math.round(bytes / (1024 * 1024))
    : null;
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
      return "Resources are healthy; no restrictions needed.";
  }
}

export function buildResourceStatusPayload(nowMs = Date.now()): Record<string, unknown> {
  const snapshot = getResourceMonitorSnapshot();
  if (!snapshot) {
    return {
      available: false,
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
    recommendation: stale ? undefined : recommendationFor(snapshot),
  };
}

export function createResourceStatusTool(): AnyAgentTool {
  return {
    label: "Resource status",
    name: "resource_status",
    description:
      "Read the container's current resource envelope: memory used vs the real container limit " +
      "(cgroup-aware), pressure state (ok/elevated/high/critical), CPU usage and throttling, activity " +
      "counters, and the largest processes by memory. Read-only and cheap. Check it before spawning " +
      "subagents, starting parallel jobs, or running memory-heavy commands (transcription, video, large " +
      "builds), and whenever the system warns about memory pressure. Includes a plain recommendation " +
      "for the current level.",
    parameters: ResourceStatusToolSchema,
    // eslint-disable-next-line @typescript-eslint/require-await
    execute: async () => {
      return jsonResult(buildResourceStatusPayload());
    },
  };
}
