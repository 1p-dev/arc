/**
 * Canon fact: which accounts are Player One AI plan accounts (A-1201-11, plan
 * `arc-000000000000/plans/player-one-ai/plan.md` in arc-arc).
 *
 * A Player One Cloud install asks the platform once, on its first start, which
 * AI plans it has (and after that only when someone asks: the Add an account
 * card or the providers tool). Each plan becomes one account of the
 * `player-one-provider` provider, stored under the profile
 * `player-one-provider:plan-<planId>`, its key an operator-managed Vault item
 * granted only to that provider.
 *
 * This module is the one answer to "is this a plan account". It is keyed on
 * the provider id and the `plan-` profile marker only: never on a base URL, a
 * CLIProxyAPI address, a router kind or a response header, all of which a
 * customer's own router shares. A customer's `cliproxy` connection, and a
 * `player-one-provider` key the operator pasted by hand
 * (`player-one-provider:default`), are never plan accounts.
 */

/** The provider every plan account belongs to (`runtime/extensions/player-one-provider`). */
export const PLAYER_ONE_PLAN_PROVIDER_ID = "player-one-provider";

/** The profile id prefix that marks a plan account: `player-one-provider:plan-<planId>`. */
export const PLAYER_ONE_PLAN_PROFILE_PREFIX = `${PLAYER_ONE_PLAN_PROVIDER_ID}:plan-`;

/** The Vault provenance source type of a plan's key: platform-owned, never carried by a backup. */
export const PLAYER_ONE_PLAN_SOURCE_TYPE = "player-one-plan";

/** The `vaultManaged` marker on a plan account's credential. */
export const PLAYER_ONE_PLAN_PROFILE_MARKER = "player-one-plan-v1";

/** The name a plan's model shows under when the platform gives none. */
export const PLAYER_ONE_AI_DISPLAY_NAME = "Player One AI";

/**
 * What a removal of a plan account says before it goes ahead (Frank's standing rule: don't lock agents down,
 * confirm instead). The removal holds: nothing adds the plan back by itself.
 */
export const PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT =
  "Player One AI is your only AI; removing it leaves no AI until you connect one, or use Check again on the Player One Provider card.";

/** The error code of a removal that waits on that confirm (`providers.delete`, `onboard.auth.remove`). */
export const PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE = "player_one_plan_remove_confirm";

/** A plan id the platform may send: letters, digits, `-` and `_`, up to 64 characters. */
const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** True when `planId` is a plan id this install accepts (it becomes part of a profile id and a Vault source id). */
export function isValidPlayerOnePlanId(planId: unknown): planId is string {
  return typeof planId === "string" && PLAN_ID.test(planId);
}

/** The profile id of a plan's account. Throws on an id `isValidPlayerOnePlanId` refuses. */
export function playerOnePlanProfileId(planId: string): string {
  if (!isValidPlayerOnePlanId(planId)) {
    throw new Error(`invalid Player One plan id: ${JSON.stringify(planId)}`);
  }
  return `${PLAYER_ONE_PLAN_PROFILE_PREFIX}${planId}`;
}

/** The plan id behind a plan account's profile id, or undefined for any other profile. */
export function playerOnePlanIdOfProfile(profileId: string): string | undefined {
  if (!profileId.startsWith(PLAYER_ONE_PLAN_PROFILE_PREFIX)) {
    return undefined;
  }
  const planId = profileId.slice(PLAYER_ONE_PLAN_PROFILE_PREFIX.length);
  return isValidPlayerOnePlanId(planId) ? planId : undefined;
}

/**
 * True when `profileId` is in the plan accounts' own space (`player-one-provider:plan-...`, any case), which only the
 * plan check writes. A writer that takes a label from anyone else refuses it, so an operator's or agent's account is
 * never taken for a plan's and removed, nor a plan's overwritten (trust review of #774, P2-3).
 */
export function isReservedPlayerOnePlanProfileId(profileId: string): boolean {
  return profileId.trim().toLowerCase().startsWith(PLAYER_ONE_PLAN_PROFILE_PREFIX);
}

/** Why a label in that space is refused. */
export const PLAYER_ONE_PLAN_LABEL_RESERVED_MESSAGE =
  "Labels starting with plan- on Player One Provider are reserved for Player One AI plans; choose another label.";

/** True when `profileId` is a Player One AI plan account. The mask and every plan guard key on this alone. */
export function isPlayerOnePlanAccount(profileId: string | undefined | null): boolean {
  return typeof profileId === "string" && playerOnePlanIdOfProfile(profileId) !== undefined;
}

/** The account name a plan account shows: "Player One · <plan name>". */
export function playerOnePlanAccountName(planName: string): string {
  return `Player One · ${planName}`;
}

/**
 * The cooldown store's name for a plan whose allowance is used up (A3): the provider stated the window, so the name
 * ends in `-limit` (`canon/availability.ts`). Spelled again in the provider's reader
 * (`extensions/player-one-provider/refusal.ts`, `PLAYER_ONE_PLAN_LIMIT_REASON`), which cannot import canon.
 */
export const PLAYER_ONE_PLAN_REST_REASON = "plan-limit";

/** The failover code of a turn refused because the plan's allowance is used up: the chat shows the used-up card. */
export const PLAYER_ONE_PLAN_USED_UP_CODE = "player_one_plan_used_up";

/** The failover code of a turn whose model the plan's key refused again after the one plan check. */
export const PLAYER_ONE_PLAN_MODEL_REFUSED_CODE = "player_one_plan_model_refused";

/** The used-up card's title (plan section 5). */
export const PLAYER_ONE_PLAN_USED_UP_TITLE = "Your free Player One AI is used up";

/** The used-up card's line under the title. */
export const PLAYER_ONE_PLAN_USED_UP_MESSAGE = "Connect your own AI to carry on now, or buy a plan.";

/** The share of the tightest usage window at which the chat is told the plan is running low, when the plan gives none. */
export const PLAYER_ONE_PLAN_DEFAULT_WARN_PERCENT = 80;

/** The providers.db `meta` key of the plan check's marker (`agents/providers/player-one-plans.ts`): server-owned. */
export const PLAYER_ONE_PLAN_META_KEY = "planCheck";

/** True when caller-supplied provider `meta` tries to set or clear the server-owned plan check marker. */
export function hasProtectedPlanCheckMetaKey(meta: unknown): boolean {
  return (
    Boolean(meta) &&
    typeof meta === "object" &&
    !Array.isArray(meta) &&
    Object.prototype.hasOwnProperty.call(meta, PLAYER_ONE_PLAN_META_KEY)
  );
}

/** Keeps the stored plan check marker across a routine provider edit, which never carries it. */
export function mergePreservingPlanCheckMeta(
  incomingMeta: Record<string, unknown> | undefined,
  existingMeta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const marker = existingMeta?.[PLAYER_ONE_PLAN_META_KEY];
  if (marker === undefined) {
    return incomingMeta;
  }
  return { ...incomingMeta, [PLAYER_ONE_PLAN_META_KEY]: marker };
}
