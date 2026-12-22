import type { SessionEntry } from "../../config/sessions.js";
import { formatOversizedPinsTrimPrompt, type PinSizeItem } from "../../sessions/session-pins.js";

export const DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS = 5 * 60 * 1000;
export const DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD = 5;
export const MEMORY_REMINDER_ROLLUP_KEY = "memory:conversation-reminder";
export const MEMORY_REMINDER_TEXT =
  "[system-message] Save any useful durable learning now, then continue the current turn. Remember: this is one of the most important things you do. Remember, or it's lost.";

export function buildMemoryReminderText(oversizedPins?: ReadonlyArray<PinSizeItem>): string {
  const trimPrompt = oversizedPins ? formatOversizedPinsTrimPrompt(oversizedPins) : undefined;
  return trimPrompt ? `${MEMORY_REMINDER_TEXT}\n${trimPrompt}` : MEMORY_REMINDER_TEXT;
}

export type MemoryReminderSettings = {
  initialDelayMs: number;
  repeatIntervalMs: number;
  replyThreshold: number;
};

export function resolveMemoryReminderSettings(): MemoryReminderSettings {
  return {
    initialDelayMs: DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
    repeatIntervalMs: DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS,
    replyThreshold: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
  };
}

export type MemoryReminderDecision =
  | { action: "none" }
  | { action: "schedule"; nextAt: number }
  | {
      action: "remind";
      nextAt: number;
    };

function normalizeTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function resolveMemoryReminderDecision(params: {
  entry?: Pick<SessionEntry, "memoryReminderNextAt" | "memoryReminderReplyCount">;
  nowMs: number;
  settings?: MemoryReminderSettings;
}): MemoryReminderDecision {
  const entry = params.entry;
  if (!entry) {
    return { action: "none" };
  }

  const settings = params.settings ?? {
    initialDelayMs: DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
    repeatIntervalMs: DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS,
    replyThreshold: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
  };
  const nowMs = Math.floor(params.nowMs);
  const initialDelayMs = Math.max(1, Math.floor(settings.initialDelayMs));
  const repeatIntervalMs = Math.max(1, Math.floor(settings.repeatIntervalMs));
  const replyThreshold = Math.max(1, Math.floor(settings.replyThreshold));
  const nextAt = normalizeTimestamp(entry.memoryReminderNextAt);

  if (nextAt === undefined) {
    return { action: "schedule", nextAt: nowMs + initialDelayMs };
  }
  if (nowMs >= nextAt && (entry.memoryReminderReplyCount ?? 0) >= replyThreshold) {
    return {
      action: "remind",
      nextAt: nowMs + repeatIntervalMs,
    };
  }
  return { action: "none" };
}
