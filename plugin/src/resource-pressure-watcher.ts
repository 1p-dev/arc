// Resource pressure watcher (#138 Phase 2): turns the gateway's
// episode-deduped pressure alerts into operator-channel deliveries.
//
//   notify      -> operator notification routed by urgency tier (external
//                  channels via operator.json routing; in-app always).
//   open-chat   -> the "a main chat spawns up" moment. Attended tenants get
//                  an in-app open-chat button; when openChatAtCritical is on
//                  (default) the guard chat is ALSO started unattended via
//                  api.runtime.subagent.run, so load shedding does not wait
//                  for a human click. The two paths share one episode-keyed
//                  chat, so a later click cannot fork a second effort.
//   recovered   -> fyi all-clear.
//
// Fail-open: every handler failure is logged and swallowed; the monitor and
// other subscribers are unaffected (the emitter isolates subscriber errors).

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  onResourcePressureAlert,
  type ResourcePressureAlertEvent,
} from "openclaw/plugin-sdk/resource-monitor";
import {
  askOperator,
  cancelOperatorRequest,
  notifyOpenChat,
  type OperatorRequestSource,
  type Urgency,
} from "./operatorChannel.js";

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

export function noticeText(event: ResourcePressureAlertEvent): string {
  const { action } = event;
  if (action.kind === "recovered") {
    return "✅ Memory pressure cleared; normal operation resumed.";
  }
  switch (action.level) {
    case "critical":
      return (
        `🔴 Memory critically low: ${memoryLine(event)}.` +
        `${topConsumerLine(event)} The main agent is being engaged to reduce load.`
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
  return (
    `URGENT: this instance is running out of memory. Working set is ${memoryLine(event)}.` +
    projectedNote +
    topConsumerLine(event) +
    " Load the resource-guard skill and follow it to reduce memory pressure now: check resource status, " +
    "identify the biggest reducible consumers, and shed load cooperatively (never interactive chats). " +
    "When pressure is back under control, summarise what you paused or stopped and what you spared."
  );
}

/** One stable chat per pressure episode, shared by clicked and unattended paths. */
export function pressureSessionKey(agentId: string, episodeId: number): string {
  return `agent:${agentId}:aa:pressure-ep${episodeId}`;
}

function resolveMainAgentId(api: OpenClawPluginApi): string {
  try {
    const list = ((api as { config?: { agents?: { list?: Array<{ id?: string; default?: boolean }> } } })
      .config?.agents?.list ?? []) as Array<{ id?: string; default?: boolean }>;
    const main = list.find((a) => a.default) ?? list[0];
    return main?.id || "main";
  } catch {
    return "main";
  }
}

async function handleAlert(api: OpenClawPluginApi, event: ResourcePressureAlertEvent): Promise<void> {
  const { action } = event;

  if (action.kind === "notify" || action.kind === "recovered") {
    const urgency: Urgency = action.kind === "recovered" ? "fyi" : action.tier;
    const result = await askOperator({
      question: noticeText(event),
      source: SOURCE,
      urgency,
      expectReply: false,
    });
    // Notify semantics: keep the row for audit, close it immediately.
    await cancelOperatorRequest({ requestId: result.requestId, reason: "notify_only" });
    return;
  }

  // open-chat: engage the main agent.
  const agentId = resolveMainAgentId(api);
  const prompt = guardPrompt(event);

  if (event.openChatAtCritical) {
    // Unattended: start the guard chat now; notify points at it. No open-chat
    // button in this path, so a click cannot fork a second shedding effort.
    const sessionKey = pressureSessionKey(agentId, action.episodeId);
    await api.runtime.subagent.run({
      sessionKey,
      agentId,
      message: prompt,
      idempotencyKey: `resource-pressure-guard-ep${action.episodeId}`,
    });
    const result = await askOperator({
      question:
        `🔴 Memory critically low: ${memoryLine(event)}.${topConsumerLine(event)} ` +
        `I have started a "resource guard" chat with the main agent to reduce load — see the chat list.`,
      source: SOURCE,
      urgency: "critical",
      expectReply: false,
    });
    await cancelOperatorRequest({ requestId: result.requestId, reason: "notify_only" });
    return;
  }

  // Attended: bell notification with the one-click open-chat action. The
  // open-chat row itself is in-app only, so also send a critical notify for
  // the external channels (the tracker suppressed the generic one).
  await notifyOpenChat({
    message: `🔴 Memory critically low: ${memoryLine(event)}. Open a chat to reduce load.`,
    prompt,
    agentId,
    buttonLabel: "Reduce load",
    source: SOURCE,
    urgency: "critical",
  });
  const result = await askOperator({
    question:
      `🔴 Memory critically low: ${memoryLine(event)}.${topConsumerLine(event)} ` +
      `Open the app and use the "Reduce load" notification to engage the main agent.`,
    source: SOURCE,
    urgency: "critical",
    expectReply: false,
  });
  await cancelOperatorRequest({ requestId: result.requestId, reason: "notify_only" });
}

/**
 * Subscribe the watcher. Multi-load safe: the plugin module evaluates from
 * several loader callsites, so the subscription is globalThis-guarded.
 * Returns the unsubscribe disposer (no-op when another load already owns it).
 */
export function startResourcePressureWatcher(api: OpenClawPluginApi): () => void {
  const g = globalThis as Record<string, unknown>;
  if (g.__resourcePressureWatcherStarted) {
    return () => {};
  }
  g.__resourcePressureWatcherStarted = true;
  const unsubscribe = onResourcePressureAlert((event) => {
    handleAlert(api, event).catch((err: unknown) => {
      api.logger.warn(`resource pressure alert delivery failed: ${String(err)}`);
    });
  });
  return () => {
    g.__resourcePressureWatcherStarted = false;
    unsubscribe();
  };
}
