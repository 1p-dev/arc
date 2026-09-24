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
    const lines = [
      `[ENGRAM_MEMORY_COOLDOWN] Engram paused Memory Space ${JSON.stringify(notice.slug)} after a failure confined to it.`,
      notice.reason,
      `Classification: ${notice.failure.scope}/${notice.failure.permanence}; ${notice.failure.category}/${notice.failure.code}.`,
      `Remediation: ${notice.failure.remediation}`,
      `Only this Memory Space is paused, until ${new Date(notice.cooldownUntil).toISOString()}; other Memory Spaces keep running.`,
    ];
    if (notice.consecutiveParks > 1) {
      lines.push(
        `This is its ${ordinal(notice.consecutiveParks)} pause in a row without a successful run, so it waits longer each time.`,
      );
    }
    const hours = Math.round(notice.windowMs / (60 * 60 * 1000));
    lines.push(
      `Within ${hours} hours, ${notice.sameFailureSpaces} Memory Space${notice.sameFailureSpaces === 1 ? " has" : "s have"} failed this way and ${notice.parkedSpaces} ${notice.parkedSpaces === 1 ? "has" : "have"} been paused for any reason. Engram pauses every Memory Space at ${notice.systemicLimit} failing the same way or ${notice.anyFailureLimit} in all.`,
      "Review /manage/engram for status and controls.",
    );
    return lines.join("\n");
  }
  if (notice.kind === "systemic_fault") {
    const hours = Math.round(notice.windowMs / (60 * 60 * 1000));
    const lines =
      notice.basis === "same_failure"
        ? [
            `[ENGRAM_SYSTEMIC_PAUSE] Engram paused sleep for every Memory Space: ${notice.spaces.length} Memory Spaces failed the same way (${notice.signature}) within ${hours} hours.`,
            `Memory Spaces: ${notice.spaces.map((space) => JSON.stringify(space.slug)).join(", ")}.`,
          ]
        : [
            `[ENGRAM_SYSTEMIC_PAUSE] Engram paused sleep for every Memory Space: ${notice.spaces.length} Memory Spaces failed within ${hours} hours in different ways, so the cause may be shared.`,
            `Memory Spaces: ${notice.spaces.map((space) => `${JSON.stringify(space.slug)} (${space.signature})`).join(", ")}.`,
          ];
    lines.push(
      `Latest, in ${JSON.stringify(notice.slug)}: ${notice.failure.reason}`,
      `Remediation: ${notice.failure.remediation}`,
    );
    if (notice.globallyDisabled) {
      lines.push(
        `The circuit is disabled after ${notice.consecutiveFailures} consecutive failures and requires operator re-enablement.`,
      );
    } else {
      const cooldown =
        notice.cooldownUntil === null ? "the operator clears the pause" : new Date(notice.cooldownUntil).toISOString();
      lines.push(`New runs are paused until ${cooldown}. Consecutive failures: ${notice.consecutiveFailures}.`);
    }
    lines.push(
      "Clearing the cooldown lifts every pause and starts the count again.",
      "Review /manage/engram for status and controls.",
    );
    return lines.join("\n");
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

function ordinal(value: number): string {
  const tens = value % 100;
  if (tens >= 11 && tens <= 13) {
    return `${value}th`;
  }
  const suffix = value % 10 === 1 ? "st" : value % 10 === 2 ? "nd" : value % 10 === 3 ? "rd" : "th";
  return `${value}${suffix}`;
}
