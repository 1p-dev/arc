import { formatRelativeInstant } from "@/lib/duration";

/**
 * The operator's words for an account cooldown, in one place: the runtime's reason codes ("weekly-limit",
 * "rate-limit-burst") are never shown as they come.
 */

/** A reason code in plain words, lower case: "weekly usage limit reached". */
export function describeCooldownReason(reason: string): string {
  if (reason === "rate-limit-burst" || reason === "rate-limit") return "rate limited repeatedly";
  if (reason === "weekly-limit") return "weekly usage limit reached";
  if (reason.endsWith("-limit")) return `${reason.slice(0, -"-limit".length)} usage limit reached`;
  return reason;
}

/**
 * A cooldown as the one sentence every page shows the operator for it: "Weekly usage limit reached. Back in 2 hours.".
 * A cooldown with no reason (a pause after failed requests) says "Cooling.".
 */
export function cooldownSentence(reason: string | undefined, until: number, now: number): string {
  const why = reason ? describeCooldownReason(reason) : "";
  const lead = why ? `${why.charAt(0).toUpperCase()}${why.slice(1)}.` : "Cooling.";
  return `${lead} Back ${until > now ? formatRelativeInstant(until, now, { midSentence: true }) : "any moment"}.`;
}
