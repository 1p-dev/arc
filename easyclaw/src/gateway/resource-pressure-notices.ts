import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import {
  onResourcePressureAlert,
  type ResourcePressureAlertEvent,
} from "../infra/resource-monitor.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SystemSeverity } from "../sessions/system-entry.js";
import { appendSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("resource-monitor");

// Turns pressure alert actions (#138 Phase 2) into durable `resource-pressure`
// system entries on the main session, so the user's timeline shows when
// pressure rose, when the system reacted, and when it cleared. The entries are
// UI-facing (forwardToModel is false by policy); the model hears about
// pressure through its per-turn system-prompt section instead.
//
// Lives gateway-side (not in the monitor) so infra/ stays free of gateway
// imports; wired from server.impl.ts next to the other event subscriptions.

function mib(bytes: number | null | undefined): string {
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? `${Math.round(bytes / (1024 * 1024))} MiB`
    : "unknown";
}

export function formatPressureNotice(event: ResourcePressureAlertEvent): {
  text: string;
  severity: SystemSeverity;
} {
  const { action, snapshot } = event;
  if (action.kind === "recovered") {
    return { text: "Memory pressure cleared; normal operation resumed.", severity: "info" };
  }
  const used = mib(snapshot.memory.workingSetBytes);
  const limit = mib(snapshot.memory.limitBytes);
  const pct =
    typeof snapshot.memory.fraction === "number"
      ? ` (${Math.round(snapshot.memory.fraction * 100)}%)`
      : "";
  const top = snapshot.topProcesses[0];
  const topNote = top ? ` Largest consumer: ${top.name} (${mib(top.rssBytes)}).` : "";
  if (action.kind === "open-chat") {
    const lead = action.persistedHigh
      ? `Memory pressure has stayed high: ${used} of ${limit}${pct}.`
      : `Memory critically low: ${used} of ${limit}${pct}.`;
    const engagement = event.openChatAtCritical
      ? " Opening a chat with the main agent to reduce load."
      : ' A "Reduce load" notification is waiting in the inbox.';
    return {
      text: `${lead}${engagement}${topNote}`,
      severity: action.persistedHigh ? "warn" : "error",
    };
  }
  switch (action.level) {
    case "critical":
      return {
        text: `Memory critically low: ${used} of ${limit}${pct}.${topNote}`,
        severity: "error",
      };
    case "high":
      return {
        text:
          `Memory pressure high: ${used} of ${limit}${pct}. Background work may be slowed; ` +
          `agents have been told to avoid heavy new work.${topNote}`,
        severity: "warn",
      };
    default:
      return {
        text: `Memory pressure elevated: ${used} of ${limit}${pct}.${topNote}`,
        severity: "info",
      };
  }
}

/**
 * Subscribe pressure alerts to main-session transcript notices. Returns the
 * unsubscribe disposer (heartbeatUnsub pattern in server.impl.ts).
 */
export function installResourcePressureNotices(deps?: {
  append?: typeof appendSystemEntry;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  return onResourcePressureAlert((event) => {
    try {
      const { text, severity } = formatPressureNotice(event);
      const result = append({
        sessionKey: resolveSessionKey(),
        type: "resource-pressure",
        severity,
        text,
        rollupKey: "resource:pressure",
        // Salted with the sample timestamp: episodeId resets every boot while
        // the main transcript persists, so an episode-based key would silently
        // dedupe a NEW incident's cards against a previous boot's entries.
        idempotencyKey: `resource-pressure:${event.snapshot.atMs}:${event.action.kind}:${event.action.level}`,
        data: {
          kind: event.action.kind,
          level: event.action.level,
          episodeId: event.action.episodeId,
          fraction: event.snapshot.memory.fraction,
          topProcesses: event.snapshot.topProcesses.slice(0, 3),
        },
      });
      if (!result.ok) {
        log.warn(`pressure notice not written: ${result.error ?? "unknown"}`);
      }
    } catch (err) {
      // Fail open: a notice failure must never affect the monitor.
      log.warn(`pressure notice failed: ${String(err)}`);
    }
  });
}
