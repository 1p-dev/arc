// Resource pressure watcher (#138 Phase 2): turns the gateway's
// episode-deduped pressure alerts into operator-channel deliveries.
//
//   notify      -> operator notification routed by urgency tier (external
//                  channels via operator.json routing; in-app always).
//   open-chat   -> the "a main chat spawns up" moment. The critical page is
//                  sent FIRST (it must survive any guard-chat failure); then,
//                  when openChatAtCritical is on (default), the guard chat is
//                  started unattended via the subagent runtime with a gateway
//                  loopback fallback (background subscribers have no request
//                  scope). If the unattended start fails, the in-app
//                  "Reduce load" button is posted so a human can still fire it.
//   recovered   -> fyi all-clear.
//
// Fail-open: the SDK seam is imported dynamically (a plugin deployed against
// an older gateway degrades to "no watcher", never a boot failure), and every
// handler failure is logged and swallowed.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { ResourcePressureAlertEvent } from "openclaw/plugin-sdk/resource-monitor";
import {
  askOperator,
  cancelOperatorRequest,
  notifyOpenChat,
  type OperatorRequestSource,
  type Urgency,
} from "./operatorChannel.js";
import {
  createLoopbackGatewaySubagentBackend,
  createPluginSubagentBackend,
  shouldFallbackToLoopbackSubagent,
} from "./subagentRuntimeFallback.js";

const SOURCE: OperatorRequestSource = { kind: "agent", agentId: "system" };

function mib(bytes: number | null | undefined): string {
  return typeof bytes === "number" && Number.isFinite(bytes)
    ? `${Math.round(bytes / (1024 * 1024))} MiB`
    : "unknown";
}

function memoryLine(event: ResourcePressureAlertEvent): string {
  const { snapshot } = event;
  const pct =
    typeof snapshot.memory.fraction === "number"
      ? ` (${Math.round(snapshot.memory.fraction * 100)}%)`
      : "";
  return `${mib(snapshot.memory.workingSetBytes)} of ${mib(snapshot.memory.limitBytes)}${pct}`;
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

export function noticeText(event: ResourcePressureAlertEvent): string {
  const { action } = event;
  if (action.kind === "recovered") {
    return "✅ Memory pressure cleared; normal operation resumed.";
  }
  switch (action.level) {
    case "critical":
      return (
        `🔴 Memory critically low: ${memoryLine(event)}.` +
        `${topConsumerLine(event)} Reduce background load, or open a chat with the main agent to shed it.`
      );
    case "high":
      return (
        `⚠️ Memory pressure high: ${memoryLine(event)}.` +
        `${topConsumerLine(event)} Agents have been told to avoid heavy new work.`
      );
    default:
      return `Memory pressure elevated: ${memoryLine(event)}.${topConsumerLine(event)}`;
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
 * gateway restarts (a fresh incident never lands in a dead incident's chat),
 * stable for retries of the same firing.
 */
export function pressureSessionKey(agentId: string, atMs: number): string {
  return `agent:${agentId}:aa:pressure-${atMs.toString(36)}`;
}

function resolveMainAgentId(api: OpenClawPluginApi): string {
  try {
    const list = ((
      api as { config?: { agents?: { list?: Array<{ id?: string; default?: boolean }> } } }
    ).config?.agents?.list ?? []) as Array<{ id?: string; default?: boolean }>;
    const main = list.find((a) => a.default) ?? list[0];
    return main?.id || "main";
  } catch {
    return "main";
  }
}

async function notifyOnly(question: string, urgency: Urgency): Promise<void> {
  const result = await askOperator({ question, source: SOURCE, urgency, expectReply: false });
  await cancelOperatorRequest({ requestId: result.requestId, reason: "notify_only" });
}

async function startGuardChat(
  api: OpenClawPluginApi,
  event: ResourcePressureAlertEvent,
): Promise<void> {
  const agentId = resolveMainAgentId(api);
  const runRequest = {
    sessionKey: pressureSessionKey(agentId, event.snapshot.atMs),
    message: guardPrompt(event),
    deliver: false,
    idempotencyKey: `resource-pressure-guard-${event.snapshot.atMs.toString(36)}`,
  };
  // Background subscribers have no gateway request scope, so the in-process
  // runtime call may refuse; the loopback backend is the sanctioned fallback
  // (same pattern as the flow runtime).
  let backend = createPluginSubagentBackend(
    api as Parameters<typeof createPluginSubagentBackend>[0],
  );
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

async function postReduceLoadButton(
  api: OpenClawPluginApi,
  event: ResourcePressureAlertEvent,
): Promise<void> {
  await notifyOpenChat({
    message: `${openChatLead(event)} Open a chat to reduce load.`,
    prompt: guardPrompt(event),
    agentId: resolveMainAgentId(api),
    buttonLabel: "Reduce load",
    source: SOURCE,
    urgency: "critical",
  });
}

async function handleAlert(
  api: OpenClawPluginApi,
  event: ResourcePressureAlertEvent,
): Promise<void> {
  const { action } = event;

  if (action.kind === "notify" || action.kind === "recovered") {
    const urgency: Urgency = action.kind === "recovered" ? "fyi" : action.tier;
    await notifyOnly(noticeText(event), urgency);
    return;
  }

  // open-chat. The page goes out FIRST: it must reach the operator even if
  // starting the guard chat fails.
  if (event.openChatAtCritical) {
    await notifyOnly(
      `${openChatLead(event)}${topConsumerLine(event)} Starting a "resource guard" chat with the main agent to reduce load — see the chat list.`,
      "critical",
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
    "critical",
  ).catch((err: unknown) => {
    api.logger.warn(`resource pressure page failed: ${String(err)}`);
  });
  await postReduceLoadButton(api, event);
}

/**
 * Subscribe the watcher. Multi-load safe: the plugin module evaluates from
 * several loader callsites, so the subscription is globalThis-guarded. The
 * SDK seam loads dynamically so a plugin deployed against an older gateway
 * (no resource-monitor subpath) degrades to "no watcher" instead of failing
 * the whole plugin boot.
 */
export function startResourcePressureWatcher(api: OpenClawPluginApi): void {
  const g = globalThis as Record<string, unknown>;
  if (g.__resourcePressureWatcherStarted) {
    return;
  }
  g.__resourcePressureWatcherStarted = true;
  void import("openclaw/plugin-sdk/resource-monitor")
    .then((seam) => {
      seam.onResourcePressureAlert((event) => {
        handleAlert(api, event).catch((err: unknown) => {
          api.logger.warn(`resource pressure alert delivery failed: ${String(err)}`);
        });
      });
      // OOM safe mode (#138 Phase 4): if this boot engaged safe mode, page
      // the operator. The in-app leg is a plain DB insert and always lands;
      // external channels deliver once they connect. Feature-detected —
      // older gateways have no safe-mode exports.
      try {
        const status = (
          seam as { getSafeModeStatus?: () => { active: boolean; locked: boolean } }
        ).getSafeModeStatus?.();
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
    })
    .catch((err: unknown) => {
      g.__resourcePressureWatcherStarted = false;
      api.logger.warn(
        `resource monitor seam unavailable (older gateway?): pressure alerts disabled: ${String(err)}`,
      );
    });
}
