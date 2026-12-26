/**
 * The used-up refusal of a Player One AI plan account, and the card it ends a turn with (A-1201-11, A3; plan section
 * 5: "Your free Player One AI is used up", with Connect your own AI and Buy a plan).
 *
 * The run loop throws it when the plan's key is refused for its allowance (`agents/providers/player-one-plan-refusal.ts`),
 * and when a turn finds the plan account resting from that refusal. It is a rate-limit failover like any other, so the
 * model chain walks on to a fallback when there is one; when nothing else serves, the walk's terminal card
 * (`model-fallback-failure.ts`) is this one, carrying the plan's buy page. Kept apart from the refusal handling so the
 * card's presenter imports nothing heavier than this.
 */
import {
  parsePlayerOnePlanTier,
  PLAYER_ONE_PLAN_PAID_UPGRADE_MESSAGE,
  PLAYER_ONE_PLAN_PAID_USED_UP_TITLE,
  playerOnePlanProviderForTier,
  playerOnePlanProviderOfProfile,
  PLAYER_ONE_PLAN_USED_UP_CODE,
  PLAYER_ONE_PLAN_USED_UP_MESSAGE,
  PLAYER_ONE_PLAN_USED_UP_TITLE,
  type PlayerOnePlanTier,
} from "../canon/player-one-plans.js";
import { FailoverError } from "./failover-error.js";

/** Where "Buy a plan" goes when the plan names no buy page: Arc's own Accounts page. */
export const PLAYER_ONE_PLAN_BUY_FALLBACK_PATH = "/admin/accounts";

export class PlayerOnePlanUsedUpError extends FailoverError {
  /** The plan's own buy page (https), when the platform gave one. */
  readonly buyUrl?: string;
  /** The plan's tier (`"free-trial"` or `"paid"`), when the platform gave a valid one. */
  readonly tier?: PlayerOnePlanTier;

  constructor(params: {
    model?: string;
    profileId?: string;
    until?: number;
    now: number;
    buyUrl?: string;
    tier?: PlayerOnePlanTier;
    cause?: unknown;
  }) {
    const retryAfterMs =
      params.until !== undefined && params.until > params.now ? params.until - params.now : undefined;
    const tier = parsePlayerOnePlanTier(params.tier);
    const title = tier === "paid" ? PLAYER_ONE_PLAN_PAID_USED_UP_TITLE : PLAYER_ONE_PLAN_USED_UP_TITLE;
    super(`${title}.`, {
      reason: "rate_limit",
      provider:
        (params.profileId && playerOnePlanProviderOfProfile(params.profileId)) || playerOnePlanProviderForTier(tier),
      ...(params.model ? { model: params.model } : {}),
      ...(params.profileId ? { profileId: params.profileId } : {}),
      status: 429,
      code: PLAYER_ONE_PLAN_USED_UP_CODE,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      cause: params.cause,
    });
    this.name = "PlayerOnePlanUsedUpError";
    if (params.buyUrl) {
      this.buyUrl = params.buyUrl;
    }
    if (tier) {
      this.tier = tier;
    }
  }
}

export function isPlayerOnePlanUsedUpError(error: unknown): error is PlayerOnePlanUsedUpError {
  return error instanceof PlayerOnePlanUsedUpError;
}

type CardFields = {
  title: string;
  message: string;
  action: { label: string; path: "/admin/accounts" };
  links: Array<{ label: string; href: string }>;
};

/**
 * The used-up card's words and its two ways on: connect your own AI, or buy/upgrade a plan.
 * Only an explicit `"paid"` tier uses the paid wording; absent or unknown values keep the free-trial wording.
 */
export function playerOnePlanUsedUpCard(buyUrl: string | undefined, tier?: PlayerOnePlanTier): CardFields {
  const paid = parsePlayerOnePlanTier(tier) === "paid";
  if (paid && buyUrl) {
    return {
      title: PLAYER_ONE_PLAN_PAID_USED_UP_TITLE,
      message: PLAYER_ONE_PLAN_PAID_UPGRADE_MESSAGE,
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Upgrade your plan", href: buyUrl }],
    };
  }
  return {
    title: paid ? PLAYER_ONE_PLAN_PAID_USED_UP_TITLE : PLAYER_ONE_PLAN_USED_UP_TITLE,
    message: PLAYER_ONE_PLAN_USED_UP_MESSAGE,
    action: { label: "Connect your own AI", path: "/admin/accounts" },
    links: [{ label: "Buy a plan", href: buyUrl ?? PLAYER_ONE_PLAN_BUY_FALLBACK_PATH }],
  };
}
