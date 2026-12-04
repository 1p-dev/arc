import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import {
  diskAttributionCoverage,
  diskRowSizeText,
  diskUnmeasuredText,
  type DiskSnapshot,
} from "../infra/resource-disk.js";
import { onGovernorPostureChange, type GovernorPostureChangeEvent } from "../infra/resource-governor.js";
import { formatMemoryPressureLine } from "../infra/resource-memory-line.js";
import {
  onResourceDiskAlert,
  onResourcePressureAlert,
  type ResourceDiskAlertEvent,
  type ResourcePressureAlertEvent,
} from "../infra/resource-monitor.js";
import { getSafeModeStatus, type SafeModeStatus } from "../infra/resource-safe-mode.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SystemSeverity } from "../sessions/system-entry.js";
import { appendSystemEntry, appendSystemEntryInSessionLane } from "./system-entry.js";

const log = createSubsystemLogger("resource-monitor");

// Turns pressure alert actions (#138 Phase 2) into durable `resource-pressure`
// system entries on the main session, so the user's timeline shows when
// pressure rose, when the system reacted, and when it cleared. The entries are
// available to the agent on replay. The UI may show or omit them independently.
//
// Lives runtime-side (not in the monitor) so infra/ stays free of runtime
// imports; wired from server.impl.ts next to the other event subscriptions.

/**
 * Why every notice installer below writes through the session lane rather than
 * calling `appendSystemEntry` directly.
 *
 * These three subscribers are called SYNCHRONOUSLY from inside the resource
 * monitor's sampling tick and the load governor's reconcile, and
 * `appendSystemEntry` loads and parses the whole target transcript
 * synchronously (`SessionManager.open`). On the main session -- which is where
 * every one of these notices goes -- that is an unbounded read on the event
 * loop, fired by a timer, at the exact moment the system is already under load.
 *
 * The 0.3.194 shakedown measured it. One monitor tick, one macrotask:
 *
 *   02:22:07.312  pressure ok -> elevated (memory 53.8%)
 *   02:22:07.347  posture normal -> conserve (cause pressure)
 *                 ....... 9016 ms, nothing logged .......
 *   02:22:16.363  pressure alert: notify at elevated (episode 1)
 *                 ....... 1696 ms, nothing logged .......
 *   02:22:18.059  [event-loop] blocked for 10628ms
 *
 * The two gaps are the governor notice and the pressure notice, appended
 * inline. Nineteen of 199 readiness samples timed out and the kubelet logged a
 * readiness failure. Four concurrent turns sat in their pre-enqueue phase for
 * seventeen seconds as bystanders.
 *
 * Through the lane the emit returns at once, the write queues behind whatever
 * that session is already doing instead of racing it -- which is what
 * `appendSystemEntryInSessionLane` exists for -- and the transcript's cold read
 * is paid asynchronously before the synchronous writer opens it. The failure
 * warnings are unchanged; they are simply logged when the write settles.
 *
 * `allowWhileDraining` on all three: a drain is exactly when these notices
 * matter most -- a restart under memory pressure is one of the things they
 * report -- and the direct writer they replace was never subject to the lane's
 * drain refusal (#546's lesson, quoted in `appendSystemEntryInSessionLane`).
 */
function mib(bytes: number | null | undefined): string {
  return typeof bytes === "number" && Number.isFinite(bytes) ? `${Math.round(bytes / (1024 * 1024))} MiB` : "unknown";
}

/** Tell the agent that owned a memory-heavy command why the previous
 * instance disappeared, so it does not blindly repeat the same command after
 * reconnecting. */
export function writeSafeModeCommandNotices(deps?: {
  append?: typeof appendSystemEntry;
  status?: SafeModeStatus;
}): number {
  const append = deps?.append ?? appendSystemEntry;
  const status = deps?.status ?? getSafeModeStatus();
  if (!status.active || status.responsibleCommands.length === 0) {
    return 0;
  }
  let written = 0;
  for (const responsible of status.responsibleCommands) {
    const text =
      `Arc restarted after severe memory pressure while your command was running: ` +
      `\`${responsible.command}\`. Its ${responsible.processName} process was using about ` +
      `${mib(responsible.rssBytes)}. Do not immediately run the same command again; ` +
      `reduce concurrency, split the work, or use a lighter check.`;
    try {
      const result = append({
        sessionKey: responsible.sessionKey,
        type: "resource-pressure",
        severity: "error",
        text,
        rollupKey: "resource:command-crash",
        idempotencyKey: `resource-command-crash:${status.prevMarker?.atMs ?? status.sinceMs}:${responsible.sessionKey}`,
        data: {
          kind: "command-crash",
          command: responsible.command,
          processName: responsible.processName,
          rssBytes: responsible.rssBytes,
          safeModeCause: status.cause,
        },
      });
      if (result.ok) {
        written += 1;
      } else {
        log.warn(`command crash notice not written: ${result.error ?? "unknown"}`);
      }
    } catch (err) {
      log.warn(`command crash notice failed: ${String(err)}`);
    }
  }
  return written;
}

export function formatPressureNotice(event: ResourcePressureAlertEvent): {
  text: string;
  severity: SystemSeverity;
} {
  const { action, snapshot } = event;
  if (action.kind === "recovered") {
    return { text: "Memory pressure cleared; normal operation resumed.", severity: "info" };
  }
  // One sentence, shared with the operator-channel watcher: working set
  // against the ceiling it was measured against, what bound that ceiling when
  // it is not the container limit, the reclaimable cache on top (#185), and
  // the heap against its own cap once it is near it.
  const memLine = formatMemoryPressureLine(snapshot);
  const top = snapshot.topProcesses[0];
  const topNote = top ? ` Largest consumer: ${top.name} (${mib(top.rssBytes)}).` : "";
  // A trend-escalated state can sit below the level's absolute threshold
  // (slope projection, SLOPE_PROJECTION_MS in resource-pressure.ts); without
  // this note such a card reads like a broken threshold alert.
  const projected = snapshot.projectedMsToLimit;
  const trendNote =
    typeof projected === "number" && projected > 0 && projected <= 5 * 60_000
      ? ` Memory is climbing fast: at the current rate the limit is roughly ${Math.max(1, Math.round(projected / 60_000))} min away.`
      : "";
  if (action.kind === "open-chat") {
    const lead = action.persistedHigh
      ? `Memory pressure has stayed high: ${memLine}.`
      : `Memory critically low: ${memLine}.`;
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
        text: `Memory critically low: ${memLine}.${trendNote}${topNote}`,
        severity: "error",
      };
    case "high":
      return {
        text:
          `Memory pressure high: ${memLine}.${trendNote} Background work may be slowed; ` +
          `agents have been told to avoid heavy new work.${topNote}`,
        severity: "warn",
      };
    default:
      return {
        text: `Memory pressure elevated: ${memLine}.${trendNote}${topNote}`,
        severity: "info",
      };
  }
}

/**
 * Subscribe pressure alerts to main-session transcript notices. Returns the
 * unsubscribe disposer (heartbeatUnsub pattern in server.impl.ts).
 */
export function installResourcePressureNotices(deps?: {
  append?: typeof appendSystemEntryInSessionLane;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendSystemEntryInSessionLane;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  return onResourcePressureAlert((event) => {
    try {
      const { text, severity } = formatPressureNotice(event);
      const result = append(
        {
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
        },
        { allowWhileDraining: true },
      );
      void result
        .then((settled) => {
          if (!settled.ok) {
            log.warn(`pressure notice not written: ${settled.error ?? "unknown"}`);
          }
        })
        .catch((err: unknown) => {
          log.warn(`pressure notice failed: ${String(err)}`);
        });
    } catch (err) {
      // Fail open: a notice failure must never affect the monitor.
      log.warn(`pressure notice failed: ${String(err)}`);
    }
  });
}

function humanBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) {
    return "unknown";
  }
  const gib = bytes / 1024 ** 3;
  if (gib >= 10) {
    return `${Math.round(gib)} GiB`;
  }
  if (gib >= 1) {
    return `${gib.toFixed(1)} GiB`;
  }
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

/**
 * The attribution table is what makes the alert actionable: "93% full" is
 * useless without "of which media is 2.1 GiB". But the walk behind it is
 * bounded (#918), so the rows are headed "Largest consumers" only when they
 * are the whole story; otherwise they are "Largest measured", a row the scan
 * did not finish reads "at least", and the unmeasured remainder gets its own
 * line.
 */
function diskAttributionTable(disk: DiskSnapshot): string {
  const coverage = diskAttributionCoverage(disk.mounts, disk.attribution);
  const rows = disk.attribution?.slice(0, 5) ?? [];
  if (!coverage || rows.length === 0) {
    return "";
  }
  const lines = rows.map((entry) => `- ${entry.label}: ${diskRowSizeText(entry, humanBytes)}`).join("\n");
  if (coverage.conclusive) {
    return `\nLargest consumers:\n${lines}`;
  }
  const heading = coverage.scanComplete ? "Largest measured:" : "Largest measured (scan incomplete):";
  const unmeasured = diskUnmeasuredText(coverage, humanBytes);
  const remainder = unmeasured ? `${unmeasured}. ` : "";
  return `\n${heading}\n${lines}\n${remainder}Confirm with a targeted du before acting on these figures.`;
}

export function formatDiskPressureNotice(event: ResourceDiskAlertEvent): {
  text: string;
  severity: SystemSeverity;
} {
  const { action, snapshot } = event;
  if (action.kind === "recovered") {
    return { text: "Disk pressure cleared; usage is back within limits.", severity: "info" };
  }
  const disk = snapshot.disk;
  const worst = disk?.mounts.reduce(
    (acc: (typeof disk.mounts)[number] | null, mount) => (acc === null || mount.fraction > acc.fraction ? mount : acc),
    null,
  );
  const usage = worst
    ? `${Math.round(worst.fraction * 100)}% used on the ${worst.label} mount ` +
      `(${humanBytes(worst.freeBytes)} free of ${humanBytes(worst.totalBytes)})`
    : "usage unknown";
  const table = disk ? diskAttributionTable(disk) : "";
  const selfHelpNote = disk?.selfHelpAtMs
    ? " An automatic cleanup pass (history rollups, cron run logs, WAL truncation) has already run."
    : "";
  if (action.kind === "open-chat") {
    // Honest per level: open-chat also fires when "high" persists 5+
    // minutes, well below the critical threshold.
    const lead = action.persistedHigh ? `Disk usage has stayed high: ${usage}.` : `Disk critically full: ${usage}.`;
    const holdNote = action.persistedHigh
      ? ""
      : " Background turns are paused until disk usage drops below critical; interactive chat keeps running.";
    // "Requesting", not "opening": the chat/notification legs live in the
    // plugin behind the feature-detected disk seam — an older plugin never
    // performs them, and this card must not claim an action that may not
    // have happened (new-gateway/old-plugin skew is sanctioned degradation).
    const engagement = event.openChatAtCritical
      ? " Requesting a resource-guard chat with the main agent to free space."
      : ' Requesting a "Free disk space" notification for the inbox.';
    return {
      text: `${lead}${selfHelpNote}${holdNote}${engagement}${table}`,
      severity: action.persistedHigh ? "warn" : "error",
    };
  }
  switch (action.level) {
    case "critical":
      return {
        text: `Disk critically full: ${usage}.${selfHelpNote} Background turns are paused until disk usage drops below critical; interactive chat keeps running.${table}`,
        severity: "error",
      };
    case "high":
      return {
        text: `Disk space running low: ${usage}.${selfHelpNote}${table}`,
        severity: "warn",
      };
    default:
      return {
        text: `Disk usage elevated: ${usage}.`,
        severity: "info",
      };
  }
}

/**
 * Subscribe disk-pressure alerts (#138 Phase 5) to main-session transcript
 * notices. Reuses the resource-pressure entry type (a new type would be
 * silently degraded by older readers) with a distinct rollup/idempotency
 * namespace so disk and memory cards never roll up together.
 */
export function installResourceDiskNotices(deps?: {
  append?: typeof appendSystemEntryInSessionLane;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendSystemEntryInSessionLane;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  return onResourceDiskAlert((event) => {
    try {
      const { text, severity } = formatDiskPressureNotice(event);
      const result = append(
        {
          sessionKey: resolveSessionKey(),
          type: "resource-pressure",
          severity,
          text,
          rollupKey: "resource:disk",
          // Sample-timestamp salt, never per-boot counters (see the memory
          // installer above for why).
          idempotencyKey: `resource-disk:${event.snapshot.atMs}:${event.action.kind}:${event.action.level}`,
          data: {
            kind: event.action.kind,
            level: event.action.level,
            episodeId: event.action.episodeId,
            fraction: event.snapshot.disk?.fraction ?? null,
            mounts: event.snapshot.disk?.mounts,
            attribution: event.snapshot.disk?.attribution?.slice(0, 5),
          },
        },
        { allowWhileDraining: true },
      );
      void result
        .then((settled) => {
          if (!settled.ok) {
            log.warn(`disk notice not written: ${settled.error ?? "unknown"}`);
          }
        })
        .catch((err: unknown) => {
          log.warn(`disk notice failed: ${String(err)}`);
        });
    } catch (err) {
      // Fail open: a notice failure must never affect the monitor — and at
      // disk-critical this write may well fail; the operator-channel and
      // broadcast legs carry the alert regardless.
      log.warn(`disk notice failed: ${String(err)}`);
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
    const cause = event.cause === "stale" ? "resource readings went stale (failing open)" : "pressure cleared";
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
  const severity: SystemSeverity = event.posture === "halt" ? "error" : event.posture === "shed" ? "warn" : "info";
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
  append?: typeof appendSystemEntryInSessionLane;
  resolveSessionKey?: () => string;
}): () => void {
  const append = deps?.append ?? appendSystemEntryInSessionLane;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  return onGovernorPostureChange((event) => {
    try {
      const { text, severity } = formatGovernorNotice(event);
      const result = append(
        {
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
        },
        { allowWhileDraining: true },
      );
      void result
        .then((settled) => {
          if (!settled.ok) {
            log.warn(`governor notice not written: ${settled.error ?? "unknown"}`);
          }
        })
        .catch((err: unknown) => {
          log.warn(`governor notice failed: ${String(err)}`);
        });
    } catch (err) {
      // Fail open: a notice failure must never affect the governor.
      log.warn(`governor notice failed: ${String(err)}`);
    }
  });
}
