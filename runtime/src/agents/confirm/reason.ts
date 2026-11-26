/**
 * The agent's reason for a confirmed call, cleaned once where it enters (a
 * tool's `reason`, exec's first, A-1126-37), before it is shown in the chat or
 * written to the gateway log (security review, 2026-10-20): control and format characters (newlines,
 * terminal escapes, bidirectional overrides) and line or paragraph separators
 * become spaces, runs of space collapse, and it is capped.
 */

export const MAX_CONFIRM_REASON_CHARS = 300;

/** The reason as one plain line, or undefined when nothing readable is left. */
export function cleanConfirmReason(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const flat = raw
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (flat === "") {
    return undefined;
  }
  if (flat.length <= MAX_CONFIRM_REASON_CHARS) {
    return flat;
  }
  // Cut in code units, then drop half a surrogate pair the cut may leave.
  return `${flat.slice(0, MAX_CONFIRM_REASON_CHARS - 3).replace(/[\uD800-\uDBFF]$/u, "")}...`;
}
