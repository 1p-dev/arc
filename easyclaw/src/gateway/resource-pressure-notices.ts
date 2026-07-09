import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import {
  onGovernorPostureChange,
  type GovernorPostureChangeEvent,
} from "../infra/resource-governor.js";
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

export function formatGovernorNotice(event: GovernorPostureChangeEvent): {
  text: string;
  severity: SystemSeverity;
} {
  const pct =
    typeof event.snapshot?.memory.fraction === "number"
      ? ` (memory ${Math.round(event.snapshot.memory.fraction * 100)}%)`
      : "";
  if (event.posture === "normal") {
    // Honest release wording: dark mode never restricted anything, a
    // kill-switch disable is not "pressure cleared", and a safe-mode hold
    // releasing is neither.
    if (event.cause === "safe-mode") {
      return {
        text: "Load governor: safe-mode hold released; background auto-resume restored.",
        severity: "info",
      };
    }
    if (event.cause === "disabled") {
      return {
        text: "Load governor: disabled by config; no further load governing.",
        severity: "info",
      };
    }
    const cause =
      event.cause === "stale" ? "resource readings went stale (failing open)" : "pressure cleared";
    if (event.mode === "dark") {
      return {
        text: `Load governor (observe mode): ${cause}; the observation episode ended — nothing was restricted.`,
        severity: "info",
      };
    }
    return {
      text: `Load governor: restrictions lifted — ${cause}; background work resumed.`,
      severity: "info",
    };
  }
  const what = event.restrictions.join(", ");
  if (event.cause === "safe-mode") {
    return {
      text:
        "Load governor: SAFE MODE — this instance probably ran out of memory on its last run. " +
        "Background auto-resume is held so the restart cannot rebuild the workload that caused it; " +
        "interactive chats are unaffected. The hold releases on its own unless repeated crashes locked it.",
      severity: "error",
    };
  }
  if (event.cause === "mode-change") {
    return {
      text:
        event.mode === "enforce"
          ? `Load governor: switched from observing to ENFORCING${pct}: ${what}. Interactive chats are unaffected.`
          : `Load governor: switched from enforcing to observe mode${pct}; restrictions released, decisions are recorded only.`,
      severity: event.mode === "enforce" ? "warn" : "info",
    };
  }
  if (event.mode === "dark") {
    return {
      text:
        `Load governor (observe mode): would restrict background work${pct}: ${what}. ` +
        `No action taken; set resources.governor.mode to "enforce" to act.`,
      severity: "info",
    };
  }
  const severity: SystemSeverity =
    event.posture === "halt" ? "error" : event.posture === "shed" ? "warn" : "info";
  return {
    text: `Load governor: restricting background work${pct}: ${what}. Interactive chats are unaffected.`,
    severity,
  };
}

/**
 * Subscribe governor posture changes to main-session transcript notices —
 * the "transcript entry" leg of the governor's visibility contract. Reuses
 * the resource-pressure entry type (a new type would be silently degraded by
 * older readers) with a distinct rollup/idempotency namespace.
 */
export function installResourceGovernorNotices(deps?: {
  append?: typeof appendSystemEntry;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  return onGovernorPostureChange((event) => {
    try {
      const { text, severity } = formatGovernorNotice(event);
      const result = append({
        sessionKey: resolveSessionKey(),
        type: "resource-pressure",
        severity,
        text,
        rollupKey: "resource:governor",
        // Transition-timestamp salt, never per-boot counters (see above).
        idempotencyKey: `resource-governor:${event.atMs}:${event.posture}`,
        data: {
          kind: "governor",
          posture: event.posture,
          previous: event.previous,
          mode: event.mode,
          stale: event.stale,
          restrictions: event.restrictions,
          fraction: event.snapshot?.memory.fraction ?? null,
        },
      });
      if (!result.ok) {
        log.warn(`governor notice not written: ${result.error ?? "unknown"}`);
      }
    } catch (err) {
      // Fail open: a notice failure must never affect the governor.
      log.warn(`governor notice failed: ${String(err)}`);
    }
  });
}
