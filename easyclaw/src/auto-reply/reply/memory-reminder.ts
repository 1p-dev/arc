import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";

export const DEFAULT_MEMORY_REMINDER_INTERVAL_MS = 20 * 60 * 1000;
export const DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD = 6;
export const MEMORY_REMINDER_ROLLUP_KEY = "memory:conversation-reminder";
export const MEMORY_REMINDER_TEXT = "[system-message] Reminder to remember";

export type MemoryReminderSettings = {
  intervalMs: number;
  replyThreshold: number;
};

/**
 * The old config switch remains readable so an existing explicit opt-out keeps
 * working. The retired prompt, token-distance, and transcript-size settings no
 * longer affect reminder behavior.
 */
export function resolveMemoryReminderSettings(cfg?: OpenClawConfig): MemoryReminderSettings | null {
  if (cfg?.agents?.defaults?.compaction?.memoryFlush?.enabled === false) {
    return null;
  }
  return {
    intervalMs: DEFAULT_MEMORY_REMINDER_INTERVAL_MS,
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
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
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
    intervalMs: DEFAULT_MEMORY_REMINDER_INTERVAL_MS,
    replyThreshold: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
  };
  const nowMs = Math.floor(params.nowMs);
  const intervalMs = Math.max(1, Math.floor(settings.intervalMs));
  const replyThreshold = Math.max(1, Math.floor(settings.replyThreshold));
  const nextAt = normalizeTimestamp(entry.memoryReminderNextAt);

  if (nextAt === undefined) {
    return { action: "schedule", nextAt: nowMs + intervalMs };
  }
  if (nowMs >= nextAt && (entry.memoryReminderReplyCount ?? 0) >= replyThreshold) {
    return {
      action: "remind",
      nextAt: nowMs + intervalMs,
    };
  }
  return { action: "none" };
}
