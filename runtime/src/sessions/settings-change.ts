import type { ElevatedLevel, ReasoningLevel } from "../auto-reply/thinking.js";
import type { CompactionSettings } from "../config/compaction-settings.js";
import type { SessionEntry } from "../config/sessions.js";
import { countedChatFastMode } from "../config/sessions/chat-fast-mode.js";
import { enqueueSystemEvent } from "../infra/system-events.js";

/**
 * THE shared vocabulary for per-session setting changes (model / thinking /
 * fast / reasoning / elevated / compaction), used by every writer — the sessions.patch RPC,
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
  /** The session's own compaction settings; undefined means it sets none and every field takes the default. */
  compaction?: { from?: CompactionSettings; to?: CompactionSettings };
};

/** The settings a change notice is about, by the context keys this module and the slash directives enqueue them under. */
const SETTINGS_MODE_SLOTS: ReadonlySet<string> = new Set(["thinking", "fast", "reasoning", "elevated", "compaction"]);

/**
 * The setting a queued system event announces a change of, or undefined for
 * any other event. A newer change of the same setting queued before the same
 * turn supersedes an older one: only the newest reaches the model in that
 * turn (auto-reply/reply/session-system-events.ts).
 * Every model change, a reset included (`model:<ref>`, `model:reset:<ref>`), is
 * one setting.
 */
export function sessionSettingsSlot(contextKey: string | null | undefined): string | undefined {
  const key = contextKey?.trim().toLowerCase();
  if (!key) {
    return undefined;
  }
  if (key.startsWith("model:")) {
    return "model";
  }
  const mode = key.startsWith("mode:") ? key.slice("mode:".length) : undefined;
  return mode && SETTINGS_MODE_SLOTS.has(mode) ? mode : undefined;
}

/** The session's own compaction settings in a fixed field order, so two equal records compare equal. */
const compactionLabel = (settings: CompactionSettings | undefined): string | undefined =>
  settings
    ? JSON.stringify([settings.trigger, settings.summary, settings.idle?.enabled, settings.idle?.percent])
    : undefined;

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
  const beforeFast = countedChatFastMode(before);
  const afterFast = countedChatFastMode(after);
  if (beforeFast !== afterFast) {
    delta.fastMode = { from: beforeFast, to: afterFast };
  }
  if (before?.reasoningLevel !== after.reasoningLevel) {
    delta.reasoningLevel = { from: before?.reasoningLevel, to: after.reasoningLevel };
  }
  if (before?.elevatedLevel !== after.elevatedLevel) {
    delta.elevatedLevel = { from: before?.elevatedLevel, to: after.elevatedLevel };
  }
  if (compactionLabel(before?.compaction) !== compactionLabel(after.compaction)) {
    delta.compaction = { from: before?.compaction, to: after.compaction };
  }
  return Object.keys(delta).length > 0 ? delta : undefined;
}

/**
 * Who asked for the change. Absent means the operator drove it directly (the
 * picker, a slash directive, or the session-overrides bag a new chat opens
 * with), which is the ordinary case and reads as before. `"agent"` marks a
 * switch the agent made for itself through its own `models` tool — a real
 * capability, but one an operator has no other way to tell apart, because the
 * event text is identical on every path (old tracker #331).
 */
export type SessionSettingsOrigin = "agent";

// Canonical agent-facing event texts. The slash-directive path re-exports and
// uses these too — one wording everywhere.
export const formatModelSwitchEvent = (label: string, alias?: string, initiatedBy?: SessionSettingsOrigin) => {
  const target = alias ? `${alias} (${label})` : label;
  // These events are drained into the next prompt body, and the web UI renders
  // that block verbatim as a "System event" card, so this one string is read by
  // both the agent ("I did this") and the operator ("the agent did this").
  return initiatedBy === "agent" ? `Model switched to ${target} by the agent.` : `Model switched to ${target}.`;
};

export const formatThinkingSwitchEvent = (level: string | undefined) =>
  !level || level === "off" ? "Thinking disabled." : `Thinking level set to ${level}.`;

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

/**
 * What the session's own compaction settings now are. A field the session does
 * not set reads as the default, since its value is the configuration's and can
 * move without this session changing. They apply from the next run.
 */
export const formatCompactionSettingsEvent = (
  settings: CompactionSettings | undefined,
  initiatedBy?: SessionSettingsOrigin,
) => {
  const by = initiatedBy === "agent" ? " by the agent" : "";
  if (!settings) {
    return `Compaction settings reset to the defaults${by}.`;
  }
  const trigger =
    settings.trigger === undefined
      ? "trigger default"
      : settings.trigger === "full"
        ? "trigger when full"
        : `trigger at ${settings.trigger.percent}%`;
  const summary =
    settings.summary === undefined
      ? "summary default"
      : "tokens" in settings.summary
        ? `summary ${settings.summary.tokens.toLocaleString("en-US")} tokens`
        : `summary ${settings.summary.percent}% of the window`;
  const idleState =
    settings.idle?.enabled === undefined ? "idle default" : settings.idle.enabled ? "idle on" : "idle off";
  const idle = settings.idle?.percent === undefined ? idleState : `${idleState} at ${settings.idle.percent}%`;
  return `Compaction settings changed${by}: ${trigger}, ${summary}, ${idle}. They apply from the next run.`;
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
  initiatedBy?: SessionSettingsOrigin;
}): void {
  const { sessionKey, delta, initiatedBy } = params;
  if (delta.model?.to) {
    enqueueSystemEvent(formatModelSwitchEvent(delta.model.to, undefined, initiatedBy), {
      sessionKey,
      // Keep the context key on the target alone: it dedupes repeat announcements
      // of the same model, and who asked must not open a second slot for it.
      contextKey: `model:${delta.model.to}`,
    });
  }
  if (delta.thinkingLevel) {
    // A cleared override (to === undefined) reverts to the model DEFAULT, which
    // may itself be on (adaptive/medium). Announcing "Thinking disabled." there
    // would be a false signal — say it reset to the default instead. An
    // explicit "off" still reads as disabled.
    enqueueSystemEvent(
      delta.thinkingLevel.to === undefined
        ? "Thinking level reset to the model default."
        : formatThinkingSwitchEvent(delta.thinkingLevel.to),
      { sessionKey, contextKey: "mode:thinking" },
    );
  }
  if (delta.fastMode) {
    enqueueSystemEvent(formatFastModeSwitchEvent(delta.fastMode.to), {
      sessionKey,
      contextKey: "mode:fast",
    });
  }
  if (delta.reasoningLevel) {
    // Same as thinking: a cleared reasoning override reverts to the (possibly
    // on) model default, so don't coerce undefined to "OFF".
    enqueueSystemEvent(
      delta.reasoningLevel.to === undefined
        ? "Reasoning reset to the model default."
        : formatReasoningEvent(delta.reasoningLevel.to as ReasoningLevel),
      { sessionKey, contextKey: "mode:reasoning" },
    );
  }
  if (delta.elevatedLevel) {
    enqueueSystemEvent(
      delta.elevatedLevel.to === undefined
        ? "Elevated reset to the default."
        : formatElevatedEvent(delta.elevatedLevel.to as ElevatedLevel),
      { sessionKey, contextKey: "mode:elevated" },
    );
  }
  if (delta.compaction) {
    enqueueSystemEvent(formatCompactionSettingsEvent(delta.compaction.to, initiatedBy), {
      sessionKey,
      contextKey: "mode:compaction",
    });
  }
}
