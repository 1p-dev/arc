import { formatRelativeInstant } from "@/lib/duration";
import { providerDisplayName } from "@/lib/provider-display";

/**
 * The operator's words for an account cooldown, in one place: the runtime's reason codes ("weekly-limit",
 * "rate-limit-burst") are never shown as they come.
 */

const PLAYER_ONE_TRIAL_PLAN_PREFIX = "player-one-trial:plan-";
const PLAYER_ONE_PLAN_PROFILE_PREFIXES = ["player-one-provider:plan-", PLAYER_ONE_TRIAL_PLAN_PREFIX] as const;

/** What a used-up one-off allowance says, in place of a time it is back. */
export const ONE_OFF_ALLOWANCE_USED_UP = "Allowance used up";

/** A reason code in plain words, lower case: "weekly usage limit reached". */
export function describeCooldownReason(reason: string): string {
  if (reason === "rate-limit-burst" || reason === "rate-limit") return "rate limited repeatedly";
  if (reason === "weekly-limit") return "weekly usage limit reached";
  if (reason === "model_cooldown" || reason === "model-cooldown") return "model cooling";
  if (reason === "suspended") return "suspended by the provider";
  if (reason.endsWith("-limit")) return `${reason.slice(0, -"-limit".length)} usage limit reached`;
  return reason;
}

export interface ModelScopedCooldownShape {
  profileId?: string;
  reason?: string;
  until: number;
  scope?: "account" | "model";
  models?: readonly string[];
}

/** True when a cooldown affects only specific models while other models on the same account still serve. */
export function isModelScopedCooldown(
  cooldown:
    | {
        reason?: string;
        until?: number;
        scope?: "account" | "model";
        models?: readonly string[];
      }
    | null
    | undefined,
): boolean {
  return Boolean(cooldown && (cooldown.scope === "model" || (cooldown.models?.length ?? 0) > 0));
}

/**
 * True when the pause is a trial plan's used-up allowance ("plan-limit", what the provider's own refusal is stored as).
 * The allowance is given once, so the pause's end is only when Arc asks the provider again: no surface shows it as a
 * time the account is back. A limit read off a usage window ("day-limit") has a reset of its own and keeps its time.
 */
export function isOneOffAllowanceUsedUp(
  cooldown: Pick<ModelScopedCooldownShape, "profileId" | "reason" | "scope" | "models"> | null | undefined,
): boolean {
  if (!cooldown?.profileId?.startsWith(PLAYER_ONE_TRIAL_PLAN_PREFIX) || isModelScopedCooldown(cooldown)) return false;
  return cooldown.reason === "plan-limit";
}

/** Short pill label for a model-scoped cooldown (e.g. "1 model cooling", "2 models cooling"). */
export function modelScopedCooldownLabel(
  cooldown: Pick<ModelScopedCooldownShape, "scope" | "models">,
): string {
  const count = (cooldown.models ?? []).map((m) => m.trim()).filter(Boolean).length;
  if (count > 0) return `${count} ${count === 1 ? "model" : "models"} cooling`;
  return "Model cooling";
}

/**
 * Honest single-sentence description for a model-scoped cooldown: names the
 * cooling model(s) and recovery timing, and makes clear other models still serve.
 */
export function modelScopedCooldownSentence(cooldown: ModelScopedCooldownShape, now: number): string {
  const names = (cooldown.models ?? []).map((m) => m.trim()).filter(Boolean);
  const subject = names.length > 0 ? names.join(", ") : "Some models";
  if (cooldown.until <= now) {
    return `${subject} cooling (back any moment); other models still serve.`;
  }
  const rel = formatRelativeInstant(cooldown.until, now, { midSentence: true });
  if (rel === "just now") {
    return `${subject} cooling (back any moment); other models still serve.`;
  }
  const timing = rel.startsWith("in ") ? `for ${rel.slice(3)}` : `until ${rel}`;
  return `${subject} cooling ${timing}; other models still serve.`;
}

/** Cooldown description choosing model-scoped copy when `scope === "model"` (or `models` is non-empty), else the account-wide sentence. */
export function accountCooldownDescription(cooldown: ModelScopedCooldownShape, now: number): string {
  if (isModelScopedCooldown(cooldown)) {
    return modelScopedCooldownSentence(cooldown, now);
  }
  if (isOneOffAllowanceUsedUp(cooldown)) return `${ONE_OFF_ALLOWANCE_USED_UP}.`;
  return cooldownSentence(cooldown.reason, cooldown.until, now);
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
    (cooldown.provider === "player-one-provider" || cooldown.provider === "player-one-trial") &&
    PLAYER_ONE_PLAN_PROFILE_PREFIXES.some((prefix) => cooldown.profileId.startsWith(prefix));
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
