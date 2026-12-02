// Resource pressure watcher (#138 Phase 2): turns the runtime's
// episode-deduped pressure alerts into operator-channel deliveries.
//
//   notify      -> operator notification routed by urgency tier (external
//                  channels via operator channel routing; in-app always).
//   open-chat   -> the "a main chat spawns up" moment. The critical page is
//                  sent FIRST (it must survive any guard-chat failure); then,
//                  for memory, when openChatAtCritical is on (default), the
//                  guard chat is started unattended via the subagent runtime
//                  with a runtime loopback fallback. Disk escalation is always
//                  attended: it posts a button that the operator must click.
//   recovered   -> fyi all-clear.
//
// Fail-open: the SDK seam is imported dynamically (a plugin deployed against
// an older runtime degrades to "no watcher", never a boot failure), and every
// handler failure is logged and swallowed.

import {
  askOperator,
  cancelOperatorRequest,
  notifyOpenChat,
  type OperatorRequestSource,
  type UrgencyInput,
} from "../../channels/operator/registry.js";
import {
  createLoopbackGatewaySubagentBackend,
  createPluginSubagentBackend,
  shouldFallbackToLoopbackSubagent,
} from "../../gateway/loopback/subagent-backend.js";
import { diskAttributionCoverage, diskRowSizeText, diskUnmeasuredText } from "../../infra/resource-disk.js";
import { formatMemoryPressureLine } from "../../infra/resource-memory-line.js";
import { onResourceDiskAlert, onResourcePressureAlert } from "../../infra/resource-monitor.js";
import type { ResourceDiskAlertEvent, ResourcePressureAlertEvent } from "../../infra/resource-monitor.js";
import { getSafeModeStatus } from "../../infra/resource-safe-mode.js";
import { normalizeNotificationLevel } from "../../notifications/index.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { startDiskSafeguardOrchestrationHandler } from "./disk-safeguard-orchestration.js";

const SOURCE: OperatorRequestSource = { kind: "agent", agentId: "system" };

function mib(bytes: number | null | undefined): string {
  return typeof bytes === "number" && Number.isFinite(bytes) ? `${Math.round(bytes / (1024 * 1024))} MiB` : "unknown";
}

function memoryLine(event: ResourcePressureAlertEvent): string {
  // Shared with the transcript card so the two cannot drift: see
  // `formatMemoryPressureLine`. Older markers carry neither a ceiling nor a
  // cache breakdown and degrade to the plain line.
  return formatMemoryPressureLine(event.snapshot);
}

function topConsumerLine(event: ResourcePressureAlertEvent): string {
  const top = event.snapshot.topProcesses[0];
  return top ? ` Largest consumer: ${top.name} (${mib(top.rssBytes)}).` : "";
}

/** Lead sentence for the open-chat moment, honest about the actual level. */
function openChatLead(event: ResourcePressureAlertEvent): string {
  return event.action.persistedHigh
    ? `⚠️ Memory pressure has stayed high: ${memoryLine(event)}.`
    : `🔴 Memory critically low: ${memoryLine(event)}.`;
}

/** A trend-escalated state can sit below the level's absolute threshold;
 *  without this note such an alert reads like a broken threshold alert. */
function trendLine(event: ResourcePressureAlertEvent): string {
  const projected = event.snapshot.projectedMsToLimit;
  return typeof projected === "number" && projected > 0 && projected <= 5 * 60_000
    ? ` Memory is climbing fast: at the current rate the limit is roughly ${Math.max(1, Math.round(projected / 60_000))} min away.`
    : "";
}

export function noticeText(event: ResourcePressureAlertEvent): string {
  const { action } = event;
  if (action.kind === "recovered") {
    return "✅ Memory pressure cleared; normal operation resumed.";
  }
  switch (action.level) {
    case "critical":
      return (
        `🔴 Memory critically low: ${memoryLine(event)}.${trendLine(event)}` +
        `${topConsumerLine(event)} Reduce background load, or open a chat with the main agent to shed it.`
      );
    case "high":
      return (
        `⚠️ Memory pressure high: ${memoryLine(event)}.${trendLine(event)}` +
        `${topConsumerLine(event)} Agents have been told to avoid heavy new work.`
      );
    default:
      return `Memory pressure elevated: ${memoryLine(event)}.${trendLine(event)}${topConsumerLine(event)}`;
  }
}

export function guardPrompt(event: ResourcePressureAlertEvent): string {
  const projected = event.snapshot.projectedMsToLimit;
  const projectedNote =
    typeof projected === "number" && projected > 0
      ? ` At the current rate the limit is roughly ${Math.max(1, Math.round(projected / 60_000))} minutes away.`
      : "";
  const lead = event.action.persistedHigh
    ? `URGENT: memory pressure on this instance has stayed high. Working set is ${memoryLine(event)}.`
    : `URGENT: this instance is running out of memory. Working set is ${memoryLine(event)}.`;
  return (
    lead +
    projectedNote +
    topConsumerLine(event) +
    " Load the resource-guard skill and follow it to reduce memory pressure now: check resource status, " +
    "identify the biggest reducible consumers, and shed load cooperatively (never interactive chats). " +
    "When pressure is back under control, summarise what you paused or stopped and what you spared."
  );
}

/**
 * One chat per open-chat firing, keyed by the sample timestamp: unique across
 * runtime restarts (a fresh incident never lands in a dead incident's chat),
 * stable for retries of the same firing.
 */
export function pressureSessionKey(agentId: string, atMs: number): string {
  return `agent:${agentId}:aa:pressure-${atMs.toString(36)}`;
}

// ── Disk pressure (#138 Phase 5) ────────────────────────────────────────────
// Own key namespace: memory and disk can both go critical on the same sample
// tick, and the shared atMs salt would otherwise collide them into one chat
// with the wrong playbook.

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

function diskLine(event: ResourceDiskAlertEvent): string {
  const disk = event.snapshot.disk;
  const worst = disk?.mounts?.reduce(
    (acc: NonNullable<typeof disk>["mounts"][number] | null, mount) =>
      acc === null || mount.fraction > acc.fraction ? mount : acc,
    null,
  );
  if (!worst) {
    return "usage unknown";
  }
  return (
    `${Math.round(worst.fraction * 100)}% used on the ${worst.label} mount ` +
    `(${humanBytes(worst.freeBytes)} free of ${humanBytes(worst.totalBytes)})`
  );
}

/**
 * The rows come from a bounded walk (#918). They are "Largest" only when they
 * are the whole story; otherwise "Largest measured", with "at least" on a row
 * the scan did not finish and the unmeasured remainder stated, because this
 * line also opens the recovery chat and the agent acts on it.
 */
function diskConsumersLine(event: ResourceDiskAlertEvent): string {
  const disk = event.snapshot.disk;
  const rows = disk?.attribution?.slice(0, 3);
  const coverage = disk ? diskAttributionCoverage(disk.mounts, disk.attribution) : null;
  if (!rows || rows.length === 0 || !coverage) {
    return "";
  }
  const parts = rows.map((row) => `${row.label} ${diskRowSizeText(row, humanBytes)}`).join(", ");
  if (coverage.conclusive) {
    return ` Largest: ${parts}.`;
  }
  const unmeasured = diskUnmeasuredText(coverage, humanBytes);
  return (
    ` Largest measured${coverage.scanComplete ? "" : " (scan incomplete)"}: ${parts};` +
    `${unmeasured ? ` ${unmeasured};` : ""} confirm with a targeted du before acting on these figures.`
  );
}

function diskSelfHelpNote(event: ResourceDiskAlertEvent): string {
  return event.snapshot.disk?.selfHelpAtMs
    ? " An automatic cleanup pass (history rollups, cron run logs, WAL truncation) has already run."
    : "";
}

export function diskNoticeText(event: ResourceDiskAlertEvent): string {
  const { action } = event;
  if (action.kind === "recovered") {
    return "✅ Disk pressure cleared; usage is back within limits.";
  }
  switch (action.level) {
    case "critical":
      return (
        `🔴 Disk critically full: ${diskLine(event)}.` +
        `${diskConsumersLine(event)}${diskSelfHelpNote(event)} Background turns are paused until space is freed; interactive chat keeps running. Free space now, or open a chat with the main agent to clean up.`
      );
    case "high":
      return `⚠️ Disk space running low: ${diskLine(event)}.${diskConsumersLine(event)}${diskSelfHelpNote(event)}`;
    default:
      return `Disk usage elevated: ${diskLine(event)}.${diskConsumersLine(event)}`;
  }
}

/** Lead sentence for the disk open-chat moment, honest about the actual level
 *  (open-chat also fires when "high" persists 5+ minutes, well below critical). */
function diskOpenChatLead(event: ResourceDiskAlertEvent): string {
  return event.action.persistedHigh
    ? `⚠️ Disk usage has stayed high: ${diskLine(event)}.`
    : `🔴 Disk critically full: ${diskLine(event)}.`;
}

export function diskRecoveryPrompt(event: ResourceDiskAlertEvent): string {
  const state = event.action.persistedHigh
    ? `Disk usage has stayed high: ${diskLine(event)}.`
    : `Disk space is critically low: ${diskLine(event)}.`;
  return [
    "I opened this recovery chat from the disk warning and authorise diagnosis in this chat.",
    `${state}${diskConsumersLine(event)}${diskSelfHelpNote(event)}`,
    "Load `heal-diskspace` and follow it. Take a fresh resource status reading before acting and after every safe cleanup action. Ask me before deleting any user data.",
  ].join("\n\n");
}

function resolveMainAgentId(api: PlayerOnePluginApi): string {
  try {
    const list = ((api as { config?: { agents?: { list?: Array<{ id?: string; default?: boolean }> } } }).config?.agents
      ?.list ?? []) as Array<{ id?: string; default?: boolean }>;
    const main = list.find((a) => a.default) ?? list[0];
    return main?.id || "main";
  } catch {
    return "main";
  }
}

function resolveConfiguredDefaultAgentId(api: PlayerOnePluginApi): string {
  try {
    const configured = (api as { config?: { agents?: { default?: string } } }).config?.agents?.default?.trim();
    return configured || resolveMainAgentId(api);
  } catch {
    return resolveMainAgentId(api);
  }
}

async function notifyOnly(question: string, urgency: UrgencyInput, reason?: string): Promise<void> {
  const level = normalizeNotificationLevel(urgency);
  const result = await askOperator({
    question,
    source: SOURCE,
    urgency: level,
    ...(level === "urgent" ? { reason: reason ?? "Resource pressure reached a critical level." } : {}),
    expectReply: false,
  });
  await cancelOperatorRequest({ requestId: result.requestId, reason: "notify_only" });
}

async function startUnattendedChat(
  api: PlayerOnePluginApi,
  runRequest: { sessionKey: string; message: string; deliver: boolean; idempotencyKey: string },
): Promise<void> {
  // Background subscribers have no runtime request scope, so the in-process
  // runtime call may refuse; the loopback backend is the sanctioned fallback
  // (same pattern as the flow runtime).
  let backend = createPluginSubagentBackend(api as Parameters<typeof createPluginSubagentBackend>[0]);
  try {
    try {
      await backend.run(runRequest);
    } catch (err) {
      if (!shouldFallbackToLoopbackSubagent(err)) {
        throw err;
      }
      backend = await createLoopbackGatewaySubagentBackend();
      await backend.run(runRequest);
    }
  } finally {
    await backend.close().catch(() => undefined);
  }
}

async function startGuardChat(api: PlayerOnePluginApi, event: ResourcePressureAlertEvent): Promise<void> {
  const agentId = resolveMainAgentId(api);
  await startUnattendedChat(api, {
    sessionKey: pressureSessionKey(agentId, event.snapshot.atMs),
    message: guardPrompt(event),
    deliver: false,
    idempotencyKey: `resource-pressure-guard-${event.snapshot.atMs.toString(36)}`,
  });
}

async function postReduceLoadButton(api: PlayerOnePluginApi, event: ResourcePressureAlertEvent): Promise<void> {
  await notifyOpenChat({
    message: `${openChatLead(event)} Open a chat to reduce load.`,
    prompt: guardPrompt(event),
    agentId: resolveMainAgentId(api),
    buttonLabel: "Reduce load",
    source: SOURCE,
    urgency: "urgent",
    reason: "Memory pressure requires immediate action to avoid an out-of-memory restart.",
  });
}

async function postFreeDiskSpaceButton(api: PlayerOnePluginApi, event: ResourceDiskAlertEvent): Promise<void> {
  await notifyOpenChat({
    message: `${diskOpenChatLead(event)} Open a chat to free space.`,
    prompt: diskRecoveryPrompt(event),
    agentId: resolveConfiguredDefaultAgentId(api),
    buttonLabel: "Free disk space",
    source: SOURCE,
    urgency: "urgent",
    reason: "Disk space is critically low and requires immediate cleanup.",
  });
}

export async function handleAlert(api: PlayerOnePluginApi, event: ResourcePressureAlertEvent): Promise<void> {
  const { action } = event;

  if (action.kind === "notify" || action.kind === "recovered") {
    const urgency: UrgencyInput = action.kind === "recovered" ? "low" : action.tier;
    await notifyOnly(
      noticeText(event),
      urgency,
      "Memory pressure reached a critical level and may interrupt running work.",
    );
    return;
  }

  // open-chat. The page goes out FIRST: it must reach the operator even if
  // starting the guard chat fails.
  if (event.openChatAtCritical) {
    await notifyOnly(
      `${openChatLead(event)}${topConsumerLine(event)} Starting a "resource guard" chat with the main agent to reduce load — see the chat list.`,
      "urgent",
      "Memory pressure reached a critical level and a resource-guard chat is starting.",
    ).catch((err: unknown) => {
      api.logger.warn(`resource pressure page failed: ${String(err)}`);
    });
    try {
      await startGuardChat(api, event);
    } catch (err) {
      api.logger.warn(
        `unattended resource-guard chat failed to start: ${String(err)}; posting the in-app button instead`,
      );
      await postReduceLoadButton(api, event);
    }
    return;
  }

  // Attended mode: in-app button plus an external page (the button row itself
  // is in-app only).
  await notifyOnly(
    `${openChatLead(event)}${topConsumerLine(event)} Open the app and use the "Reduce load" notification to engage the main agent.`,
    "urgent",
    "Memory pressure requires immediate operator action to reduce load.",
  ).catch((err: unknown) => {
    api.logger.warn(`resource pressure page failed: ${String(err)}`);
  });
  await postReduceLoadButton(api, event);
}

/** Disk alert delivery with an operator-opened recovery action. */
export async function handleDiskAlert(api: PlayerOnePluginApi, event: ResourceDiskAlertEvent): Promise<void> {
  const { action } = event;

  if (action.kind === "notify" || action.kind === "recovered") {
    const urgency: UrgencyInput = action.kind === "recovered" ? "low" : action.tier;
    await notifyOnly(diskNoticeText(event), urgency, "Disk space reached a critical level.");
    return;
  }

  // Disk recovery is always attended. The external page lands first, then the
  // in-app action waits for the operator to open a chat. Clicking the action
  // auto-sends diskRecoveryPrompt as the operator's explicit authorisation.
  const holdNote = action.persistedHigh
    ? ""
    : " Background turns are paused until space is freed; interactive chat keeps running.";
  await notifyOnly(
    `${diskOpenChatLead(event)}${diskConsumersLine(event)}${holdNote} Open the app and use the "Free disk space" notification to engage the main agent.`,
    "urgent",
    "Disk space is critically low and requires immediate operator action.",
  ).catch((err: unknown) => {
    api.logger.warn(`disk pressure page failed: ${String(err)}`);
  });
  await postFreeDiskSpaceButton(api, event);
}

/**
 * Subscribe the watcher. Multi-load safe: the plugin module evaluates from
 * several loader callsites, so the subscription is globalThis-guarded. The
 * Multi-load safe: the module evaluates from several loader callsites, so the
 * subscription is globalThis-guarded.
 */
export function startResourcePressureWatcher(api: PlayerOnePluginApi): void {
  // The hard low-disk latch is a separate mechanical event from pressure
  // alert delivery. Start its job/worker stop even if the alert watcher was
  // already initialised by another plugin loader callsite.
  startDiskSafeguardOrchestrationHandler(api);

  const g = globalThis as Record<string, unknown>;
  if (g.__resourcePressureWatcherStarted) {
    return;
  }
  g.__resourcePressureWatcherStarted = true;
  // Subscribing used to run inside a cached, feature-detected dynamic import of
  // `player-one/plugin-sdk/resource-monitor`, so a plugin deployed against an older
  // runtime degraded to "no watcher" instead of failing its boot. Both halves
  // ship from one commit and one restart now, so that layer could only turn a
  // real fault into a silent absence of alerting. Each subscription keeps its
  // own guard, which is what actually mattered: a disk subscription that throws
  // must not cost the memory one, and neither must cost the safe-mode page.
  try {
    onResourcePressureAlert((event) => {
      handleAlert(api, event).catch((err: unknown) => {
        api.logger.warn(`resource pressure alert delivery failed: ${String(err)}`);
      });
    });
  } catch (err) {
    g.__resourcePressureWatcherStarted = false;
    api.logger.warn(`resource pressure subscription failed: ${String(err)}`);
    return;
  }
  // Disk pressure (#138 Phase 5): a separate subscription so disk events are
  // never mis-worded as memory ones.
  try {
    onResourceDiskAlert((event) => {
      handleDiskAlert(api, event).catch((err: unknown) => {
        api.logger.warn(`disk pressure alert delivery failed: ${String(err)}`);
      });
    });
  } catch (err) {
    api.logger.warn(`disk pressure subscription failed: ${String(err)}`);
  }
  // OOM safe mode (#138 Phase 4): if this boot engaged safe mode, page the
  // operator. The in-app leg is a plain DB insert and always lands; external
  // channels deliver once they connect.
  try {
    const status = getSafeModeStatus();
    if (status?.active) {
      const lead = status.locked
        ? "🛟 SAFE MODE (locked): this instance crash-looped on memory and background auto-resume is held until you clear it (system.resources.safeMode.clear)."
        : "🛟 Safe mode: this instance probably ran out of memory on its last run. Background auto-resume is held for a few minutes so the restart cannot rebuild the workload that caused it.";
      void notifyOnly(
        `${lead} Interactive chat works normally. Ask the main agent to investigate with the resource-guard skill.`,
        "critical",
      ).catch((err: unknown) => {
        api.logger.warn(`safe-mode boot page failed: ${String(err)}`);
      });
    }
  } catch (err) {
    api.logger.warn(`safe-mode boot check failed: ${String(err)}`);
  }
}
