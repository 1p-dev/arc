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
  if (notice.kind === "memory_advisory") {
    return [
      `[ENGRAM_MEMORY_ADVISORY] Memory Space ${JSON.stringify(notice.slug)} needs the operator's attention. It keeps sleeping meanwhile.`,
      notice.reason,
      `Finding: ${notice.code}.`,
    ].join("\n");
  }
  if (notice.kind === "memory_scan_deferred") {
    return [
      `[ENGRAM_MEMORY_SCAN_DEFERRED] Memory Space ${JSON.stringify(notice.slug)} has not slept for ${notice.deferredScans} scans in a row: each time, checking its pending work took longer than ${Math.round(notice.timeoutMs / 1000)}s, and the scan put it off.`,
      "Sleep stays on for it, and no other Memory Space is affected. The usual cause is an inbox of tens of thousands of files, or slow storage under the Space.",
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

/**
 * What reaches the operator's bell (and their channels) as well as the main
 * chat, or null for a notice that stays in the chat.
 *
 * The main-chat line is a system event: it waits for the next turn, lives only
 * in memory, and reaches the operator only if the model relays it. For most
 * notices that is enough, because they resolve themselves. A Memory Space
 * turned off for good does not (old tracker #901: a Space stayed off for days
 * with nobody told), and neither does an advisory that needs a person, or a
 * Space whose check is put off on every scan while it shows as on, so these
 * also go to the operator directly, with the remediation.
 */
export function engramOperatorBellNotice(
  notice: EngramOperatorFaultNotice,
): { message: string; urgency: "normal" } | null {
  if (notice.kind === "memory_fault") {
    return {
      message: [
        `Engram turned Sleep off for Memory Space ${JSON.stringify(notice.slug)}, so its new notes are not being consolidated.`,
        notice.reason,
        `To fix it: ${notice.remediation}`,
      ].join("\n"),
      urgency: "normal",
    };
  }
  if (notice.kind === "memory_advisory") {
    return {
      message: [`Memory Space ${JSON.stringify(notice.slug)} needs your attention.`, notice.reason].join("\n"),
      urgency: "normal",
    };
  }
  if (notice.kind === "memory_scan_deferred") {
    return {
      message: [
        `Memory Space ${JSON.stringify(notice.slug)} is not being consolidated: checking its new notes takes too long, so Engram keeps putting it off.`,
        "To fix it: reduce its inbox (tens of thousands of files is the usual cause) or move the Space to faster storage.",
      ].join("\n"),
      urgency: "normal",
    };
  }
  return null;
}

function ordinal(value: number): string {
  const tens = value % 100;
  if (tens >= 11 && tens <= 13) {
    return `${value}th`;
  }
  const suffix = value % 10 === 1 ? "st" : value % 10 === 2 ? "nd" : value % 10 === 3 ? "rd" : "th";
  return `${value}${suffix}`;
}
