import { formatRelativeInstant } from "@/lib/duration";
import { providerDisplayName } from "@/lib/provider-display";

/**
 * The operator's words for an account cooldown, in one place: the runtime's reason codes ("weekly-limit",
 * "rate-limit-burst") are never shown as they come.
 */

const PLAYER_ONE_PLAN_PROFILE_PREFIX = "player-one-provider:plan-";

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

export interface CooldownToastInput {
  profileId: string;
  provider: string;
  label: string;
  until: number;
  reason: string;
}

/**
 * Title and description for the toast fired when a provider account enters cooldown.
 *
 * Player One AI plan accounts (`player-one-provider:plan-*`) show only the plan's account name (never the internal
 * `player-one-provider` id), and an allowance limit (`plan-limit` or any `*-limit`) never promises a `"Back around"`
 * time (a one-off trial allowance has no reset; its 31-day rest is an internal ceiling).
 */
export function cooldownToastCopy(cooldown: CooldownToastInput, now: number): { title: string; description: string } {
  const isPlanAccount =
    cooldown.provider === "player-one-provider" && cooldown.profileId.startsWith(PLAYER_ONE_PLAN_PROFILE_PREFIX);
  if (isPlanAccount) {
    const trimmed = cooldown.label.trim();
    const planName = trimmed && trimmed !== "default" && !trimmed.startsWith("plan-") ? trimmed : "Player One AI";
    const isAllowanceLimit = cooldown.reason === "plan-limit" || cooldown.reason.endsWith("-limit");
    return {
      title: `${planName} paused`,
      description: isAllowanceLimit ? "Plan allowance used up." : cooldownSentence(cooldown.reason, cooldown.until, now),
    };
  }
  return {
    title: `${providerDisplayName(cooldown.provider)} (${cooldown.label}) paused`,
    description: cooldownSentence(cooldown.reason, cooldown.until, now),
  };
}
