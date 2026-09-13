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
      `[ENGRAM_MEMORY_FAULT] Engram disabled Memory Space ${JSON.stringify(notice.slug)} after a permanent target-local failure.`,
      notice.reason,
      `Classification: ${notice.scope}/${notice.permanence}; ${notice.category}/${notice.code}.`,
      `Remediation: ${notice.remediation}`,
      "It will not run again until an operator reviews and re-enables it.",
      "Review /manage/engram for status and controls.",
    ].join("\n");
  }
  if (notice.kind === "memory_cooldown") {
    return [
      `[ENGRAM_MEMORY_COOLDOWN] Engram paused Memory Space ${JSON.stringify(notice.slug)} after a run ended without verified completion.`,
      notice.reason,
      `Classification: ${notice.failure.scope}/${notice.failure.permanence}; ${notice.failure.category}/${notice.failure.code}.`,
      `Remediation: ${notice.failure.remediation}`,
      `Only this Memory Space is paused, until ${new Date(notice.cooldownUntil).toISOString()}; other Memory Spaces keep running.`,
      "Review /manage/engram for status and controls.",
    ].join("\n");
  }
  if (notice.globallyDisabled) {
    const lines = [
      `[ENGRAM_DISABLED] Engram stopped after repeated failures. The latest failure came from Memory Space ${JSON.stringify(notice.slug)}.`,
      notice.reason,
    ];
    if (notice.failure) {
      lines.push(
        `Classification: ${notice.failure.scope}/${notice.failure.permanence}; ${notice.failure.category}/${notice.failure.code}.`,
        `Remediation: ${notice.failure.remediation}`,
      );
    }
    lines.push(
      `The circuit is disabled after ${notice.consecutiveFailures} consecutive failures and requires operator re-enablement.`,
      "Review /manage/engram for status and controls.",
    );
    return lines.join("\n");
  }
  const cooldown =
    notice.cooldownUntil === null ? "the operator clears the pause" : new Date(notice.cooldownUntil).toISOString();
  const lines = [
    `[ENGRAM_COOLDOWN] Engram entered its safety cooldown after a failure in Memory Space ${JSON.stringify(notice.slug)}.`,
    notice.reason,
  ];
  if (notice.failure) {
    lines.push(
      `Classification: ${notice.failure.scope}/${notice.failure.permanence}; ${notice.failure.category}/${notice.failure.code}.`,
      `Remediation: ${notice.failure.remediation}`,
    );
  }
  lines.push(
    `New runs are paused until ${cooldown}. Consecutive failures: ${notice.consecutiveFailures}.`,
    "Review /manage/engram for status and controls.",
  );
  return lines.join("\n");
}
