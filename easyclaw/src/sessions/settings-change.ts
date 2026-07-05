import type { ElevatedLevel, ReasoningLevel } from "../auto-reply/thinking.js";
import type { SessionEntry } from "../config/sessions.js";
import { enqueueSystemEvent } from "../infra/system-events.js";

/**
 * THE shared vocabulary for per-session setting changes (model / thinking /
 * fast / reasoning / elevated), used by every writer — the sessions.patch RPC,
 * the agent-RPC sessionOverrides bag, and the slash-directive handlers — so a
 * change behaves identically no matter which surface made it: same
 * agent-facing system events, same delta shape for observers.
 */
export type SessionSettingsDelta = {
  model?: { from?: string; to?: string };
  thinkingLevel?: { from?: string; to?: string };
  fastMode?: { from?: boolean; to?: boolean };
  reasoningLevel?: { from?: string; to?: string };
  elevatedLevel?: { from?: string; to?: string };
};

const modelLabel = (entry: SessionEntry | undefined): string | undefined => {
  const provider = entry?.providerOverride?.trim();
  const model = entry?.modelOverride?.trim();
  if (!provider && !model) {
    return undefined;
  }
  return `${provider ?? ""}/${model ?? ""}`;
};

/**
 * Settings delta between two session entries (override fields only; undefined
 * means "agent default"). Returns undefined when nothing observable changed.
 */
export function diffSessionSettings(
  before: SessionEntry | undefined,
  after: SessionEntry,
): SessionSettingsDelta | undefined {
  const delta: SessionSettingsDelta = {};
  const beforeModel = modelLabel(before);
  const afterModel = modelLabel(after);
  if (beforeModel !== afterModel) {
    delta.model = { from: beforeModel, to: afterModel };
  }
  if (before?.thinkingLevel !== after.thinkingLevel) {
    delta.thinkingLevel = { from: before?.thinkingLevel, to: after.thinkingLevel };
  }
  if (before?.fastMode !== after.fastMode) {
    delta.fastMode = { from: before?.fastMode, to: after.fastMode };
  }
  if (before?.reasoningLevel !== after.reasoningLevel) {
    delta.reasoningLevel = { from: before?.reasoningLevel, to: after.reasoningLevel };
  }
  if (before?.elevatedLevel !== after.elevatedLevel) {
    delta.elevatedLevel = { from: before?.elevatedLevel, to: after.elevatedLevel };
  }
  return Object.keys(delta).length > 0 ? delta : undefined;
}

// Canonical agent-facing event texts. The slash-directive path re-exports and
// uses these too — one wording everywhere.
export const formatModelSwitchEvent = (label: string, alias?: string) =>
  alias ? `Model switched to ${alias} (${label}).` : `Model switched to ${label}.`;

export const formatThinkingSwitchEvent = (level: string | undefined) =>
  !level || level === "off"
    ? "Thinking disabled."
    : `Thinking level set to ${level}.`;

export const formatFastModeSwitchEvent = (enabled: boolean | undefined) =>
  enabled ? "Fast mode enabled." : "Fast mode disabled.";

export const formatElevatedEvent = (level: ElevatedLevel) => {
  if (level === "full") {
    return "Elevated FULL — exec runs on host with auto-approval.";
  }
  if (level === "ask" || level === "on") {
    return "Elevated ASK — exec runs on host; approvals may still apply.";
  }
  return "Elevated OFF — exec stays in sandbox.";
};

export const formatReasoningEvent = (level: ReasoningLevel) => {
  if (level === "stream") {
    return "Reasoning STREAM — emit live <think>.";
  }
  if (level === "on") {
    return "Reasoning ON — include <think>.";
  }
  return "Reasoning OFF — hide <think>.";
};

/**
 * Enqueue the agent-facing system events for a settings delta — the same
 * events (texts + context keys) the slash-directive path produces, so the
 * agent learns about picker/RPC-made changes on its next turn exactly as it
 * would for /model, /think, /fast, /reasoning or /elevated.
 */
export function announceSessionSettingsChange(params: {
  sessionKey: string;
  delta: SessionSettingsDelta;
}): void {
  const { sessionKey, delta } = params;
  if (delta.model?.to) {
    enqueueSystemEvent(formatModelSwitchEvent(delta.model.to), {
      sessionKey,
      contextKey: `model:${delta.model.to}`,
    });
  }
  if (delta.thinkingLevel) {
    enqueueSystemEvent(formatThinkingSwitchEvent(delta.thinkingLevel.to), {
      sessionKey,
      contextKey: "mode:thinking",
    });
  }
  if (delta.fastMode) {
    enqueueSystemEvent(formatFastModeSwitchEvent(delta.fastMode.to), {
      sessionKey,
      contextKey: "mode:fast",
    });
  }
  if (delta.reasoningLevel) {
    enqueueSystemEvent(formatReasoningEvent((delta.reasoningLevel.to ?? "off") as ReasoningLevel), {
      sessionKey,
      contextKey: "mode:reasoning",
    });
  }
  if (delta.elevatedLevel) {
    enqueueSystemEvent(formatElevatedEvent((delta.elevatedLevel.to ?? "off") as ElevatedLevel), {
      sessionKey,
      contextKey: "mode:elevated",
    });
  }
}
