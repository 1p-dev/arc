import type { EngramOperatorFaultNotice } from "./types.js";

export function formatEngramOperatorFaultNotice(notice: EngramOperatorFaultNotice): string {
  if (notice.kind === "coordinator_fault") {
    return [
      "[ENGRAM_COORDINATOR_FAULT] Engram could not inspect its Memory Space inventory.",
      notice.reason,
      `No new sleep runs will be scheduled before ${new Date(notice.retryAt).toISOString()}.`,
      "Review /manage/engram for status and controls.",
    ].join("\n");
  }
  if (notice.kind === "memory_fault") {
    return [
      `[ENGRAM_MEMORY_FAULT] Engram disabled Memory Space ${JSON.stringify(notice.slug)} after inspection failed.`,
      notice.reason,
      "It will not run again until an operator reviews and re-enables it.",
      "Review /manage/engram for status and controls.",
    ].join("\n");
  }
  if (notice.globallyDisabled) {
    return [
      "[ENGRAM_DISABLED] Engram stopped after repeated failures.",
      notice.reason,
      `The circuit is disabled after ${notice.consecutiveFailures} consecutive failures and requires operator re-enablement.`,
      "Review /manage/engram for status and controls.",
    ].join("\n");
  }
  const cooldown =
    notice.cooldownUntil === null
      ? "the operator clears the pause"
      : new Date(notice.cooldownUntil).toISOString();
  return [
    "[ENGRAM_COOLDOWN] Engram entered its safety cooldown.",
    notice.reason,
    `New runs are paused until ${cooldown}. Consecutive failures: ${notice.consecutiveFailures}.`,
    "Review /manage/engram for status and controls.",
  ].join("\n");
}
