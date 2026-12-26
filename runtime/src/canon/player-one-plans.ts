/**
 * Canon fact: which accounts are Player One plan accounts (A-1201-11, plan
 * the Player One AI plan), and which of them are the trial's
 * (D-1207, two Player One extensions: the two-player-one-extensions plan).
 *
 * A Player One Cloud install asks the platform once, on its first start, which
 * AI plans it has (and after that only when someone asks: the Add an account
 * card or the providers tool). Each plan becomes one account, its key an
 * operator-managed Vault item granted only to the account's provider:
 * - a free-trial plan (`tier: "free-trial"`, or no tier) is Player One Trial's, `player-one-trial:plan-<planId>`,
 *   whose one model is the hidden "Player One AI";
 * - a paid plan (`tier: "paid"`) is Player One Provider's, `player-one-provider:plan-<planId>`, which shows the
 *   router's models under their real names.
 *
 * This module is the one answer to "is this a plan account" and "is this the trial". It is keyed on the provider
 * ids and the `plan-` profile marker only: never on a base URL, a CLIProxyAPI address, a router kind or a response
 * header, all of which a customer's own router shares. A customer's `cliproxy` connection, and a
 * `player-one-provider` key the operator pasted by hand (`player-one-provider:default`), are never plan accounts.
 */

/** Player One Trial (`runtime/extensions/player-one-trial`): the free trial's hidden "Player One AI". */
export const PLAYER_ONE_TRIAL_PROVIDER_ID = "player-one-trial";

/** Player One Provider (`runtime/extensions/player-one-provider`): keys, and paid plans' accounts. */
export const PLAYER_ONE_PROVIDER_ID = "player-one-provider";

/**
 * The providers.db row that holds the plan check's one marker (revision, removed plans, the plans' models): Player
 * One Provider's, as before the trial had a provider of its own, so no install's marker moves (review of the
 * two-extensions design, C4).
 */
export const PLAYER_ONE_PLAN_MARKER_PROVIDER_ID = PLAYER_ONE_PROVIDER_ID;

/** Every provider a plan account may belong to. */
export const PLAYER_ONE_PLAN_PROVIDER_IDS: readonly string[] = [PLAYER_ONE_TRIAL_PROVIDER_ID, PLAYER_ONE_PROVIDER_ID];

/** The provider a plan of `tier` is an account of: only an explicit `"paid"` is Player One Provider's. */
export function playerOnePlanProviderForTier(tier: unknown): string {
  return tier === "paid" ? PLAYER_ONE_PROVIDER_ID : PLAYER_ONE_TRIAL_PROVIDER_ID;
}

/** True when `provider` is one a plan account may belong to (trimmed, any case). */
export function isPlayerOnePlanProvider(provider: string | undefined | null): boolean {
  const normalized = provider?.trim().toLowerCase();
  return normalized !== undefined && PLAYER_ONE_PLAN_PROVIDER_IDS.includes(normalized);
}

/** True when `provider` is Player One Trial (trimmed, any case). */
export function isPlayerOneTrialProvider(provider: string | undefined | null): boolean {
  return provider?.trim().toLowerCase() === PLAYER_ONE_TRIAL_PROVIDER_ID;
}

/** The profile id prefix that marks a plan account of `provider`: `<provider>:plan-`. */
export function playerOnePlanProfilePrefix(provider: string): string {
  return `${provider}:plan-`;
}

/** The Vault provenance source type of a plan's key: platform-owned, never carried by a backup. */
export const PLAYER_ONE_PLAN_SOURCE_TYPE = "player-one-plan";

/** The `vaultManaged` marker on a plan account's credential. */
export const PLAYER_ONE_PLAN_PROFILE_MARKER = "player-one-plan-v1";

/** The name a plan's model shows under when the platform gives none. */
export const PLAYER_ONE_AI_DISPLAY_NAME = "Player One AI";

/**
 * The model id a trial plan's model is offered under: `player-one-trial/player-one-ai`, whatever model the plan holds.
 * Stable, so a chat pinned to it survives a model change. The real model's id is sent on the wire only
 * (`agents/providers/player-one-plan-models.ts`); nothing Arc shows or records carries it.
 */
export const PLAYER_ONE_AI_MODEL_ID = "player-one-ai";

/**
 * The trial's model under the provider it had before Player One Trial was its own (`player-one-provider/player-one-ai`):
 * read as `player-one-trial/player-one-ai` wherever a ref is parsed, so a stored pin, list, fallback, cron model or
 * session override is never rewritten and still names the trial (D-1201 A2: plans never rewrite pins). Player One
 * Provider has no row of that id: its rows are real models.
 */
export function playerOneLegacyTrialModelRef(
  provider: string,
  modelId: string,
): { provider: string; model: string } | undefined {
  return provider === PLAYER_ONE_PROVIDER_ID && modelId === PLAYER_ONE_AI_MODEL_ID
    ? { provider: PLAYER_ONE_TRIAL_PROVIDER_ID, model: PLAYER_ONE_AI_MODEL_ID }
    : undefined;
}

/** True for the plan row's ref: the provider and the stable id, nothing else (no base URL, no router kind). */
export function isPlayerOneAiModel(provider: string | undefined | null, modelId: string | undefined | null): boolean {
  return provider?.trim() === PLAYER_ONE_TRIAL_PROVIDER_ID && modelId?.trim() === PLAYER_ONE_AI_MODEL_ID;
}

/**
 * The fields of a model entry that name or fingerprint a plan's real model: its wire (the maker's API), its tokenizer
 * family (the maker and the model's generation), its grades and the router mapping fields. The list price goes too:
 * the row is priced at zero, as a turn on the plan is (trust review of #782, P1-1).
 */
const PLAN_MODEL_IDENTITY_FIELDS = [
  "api",
  "tokenizerFamily",
  "grades",
  "canonicalRef",
  "maker",
  "mappingStatus",
  "upstream",
  "upstreams",
  "costUnknown",
] as const;

/**
 * A model entry as a client may see it (`models.list`, `models.get`): the plan row without the fields that name or
 * fingerprint its real model, at no cost. Every other entry, a customer's router's included, is returned as it is.
 * The gateway keeps the real facts on its own row, for dispatch, compaction and routing.
 */
export function withoutPlanModelIdentity<T extends { provider: string; id: string }>(entry: T): T {
  if (!isPlayerOneAiModel(entry.provider, entry.id)) {
    return entry;
  }
  const shown = { ...entry } as unknown as Record<string, unknown>;
  for (const field of PLAN_MODEL_IDENTITY_FIELDS) {
    delete shown[field];
  }
  shown.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return shown as unknown as T;
}

/**
 * What a removal of a plan account says before it goes ahead (Frank's standing rule: don't lock agents down,
 * confirm instead). The removal holds: nothing adds the plan back by itself.
 */
export const PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT =
  "Player One AI is your only AI account. Once it is removed, only a local model or this computer's own cloud login, which bills per use, can still answer, if you have one. To bring it back, choose Use this plan on the Player One Provider card.";

/** The error code of a removal that waits on that confirm (`providers.delete`, `onboard.auth.remove`). */
export const PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE = "player_one_plan_remove_confirm";

/**
 * The one line the operator sees when connecting their own AI removed the plan accounts (Frank, 1 Dec 17:13: "Own
 * provider connected: Player One AI is removed"). No confirm and no refusal: the removal is automatic, and the card's
 * "Use this plan" brings a plan back.
 */
export const PLAYER_ONE_PLANS_REMOVED_TEXT = "Player One AI removed: you're using your own AI now.";

/** A plan id the platform may send: letters, digits, `-` and `_`, up to 64 characters. */
const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** True when `planId` is a plan id this install accepts (it becomes part of a profile id and a Vault source id). */
export function isValidPlayerOnePlanId(planId: unknown): planId is string {
  return typeof planId === "string" && PLAN_ID.test(planId);
}

/** The profile id of a plan's account, under the provider its tier gives. Throws on an id `isValidPlayerOnePlanId` refuses. */
export function playerOnePlanProfileId(planId: string, tier?: unknown): string {
  if (!isValidPlayerOnePlanId(planId)) {
    throw new Error(`invalid Player One plan id: ${JSON.stringify(planId)}`);
  }
  return `${playerOnePlanProfilePrefix(playerOnePlanProviderForTier(tier))}${planId}`;
}

/** The plan id behind a plan account's profile id (under either plan provider), or undefined for any other profile. */
export function playerOnePlanIdOfProfile(profileId: string): string | undefined {
  for (const provider of PLAYER_ONE_PLAN_PROVIDER_IDS) {
    const prefix = playerOnePlanProfilePrefix(provider);
    if (profileId.startsWith(prefix)) {
      const planId = profileId.slice(prefix.length);
      return isValidPlayerOnePlanId(planId) ? planId : undefined;
    }
  }
  return undefined;
}

/** The provider of a plan account's profile id, or undefined for any other profile. */
export function playerOnePlanProviderOfProfile(profileId: string): string | undefined {
  return playerOnePlanIdOfProfile(profileId) === undefined ? undefined : profileId.slice(0, profileId.indexOf(":"));
}

/**
 * True when `profileId` is in the plan accounts' own space (`player-one-trial:plan-...` or
 * `player-one-provider:plan-...`, any case), which only the plan check writes. A writer that takes a label from anyone
 * else refuses it, so an operator's or agent's account is never taken for a plan's and removed, nor a plan's
 * overwritten (trust review of #774, P2-3).
 */
export function isReservedPlayerOnePlanProfileId(profileId: string): boolean {
  const normalized = profileId.trim().toLowerCase();
  return PLAYER_ONE_PLAN_PROVIDER_IDS.some((provider) => normalized.startsWith(playerOnePlanProfilePrefix(provider)));
}

/** Why a label in that space is refused. */
export const PLAYER_ONE_PLAN_LABEL_RESERVED_MESSAGE =
  "Labels starting with plan- on Player One Provider or Player One Trial are reserved for Player One plans; choose another label.";

/** True when `profileId` is a Player One plan account, trial or paid. Every plan guard keys on this. */
export function isPlayerOnePlanAccount(profileId: string | undefined | null): boolean {
  return typeof profileId === "string" && playerOnePlanIdOfProfile(profileId) !== undefined;
}

/** True when `profileId` is a trial plan account (Player One Trial's): the mask and own-AI removal key on this. */
export function isPlayerOneTrialAccount(profileId: string | undefined | null): boolean {
  return (
    typeof profileId === "string" &&
    isPlayerOnePlanAccount(profileId) &&
    profileId.startsWith(playerOnePlanProfilePrefix(PLAYER_ONE_TRIAL_PROVIDER_ID))
  );
}

/**
 * True when a stored credential is a plan account's, read off the credential alone for the readers that hold no
 * profile id (the account kind and the cost seam): a plan provider (trial or Player One Provider), the plan check's `vaultManaged` marker and a
 * valid plan id, all of which only the plan check writes (`agents/providers/player-one-plans.ts` planCredential). Like
 * `isPlayerOnePlanAccount`, never keyed on a base URL, a router kind or a header: an operator's own Player One
 * Provider key and every other provider's credential, a customer's router included, are not plan accounts.
 */
export function isPlayerOnePlanCredential(
  credential: { provider?: unknown; metadata?: Readonly<Record<string, unknown>> } | undefined, // secret-scan-ok -- typed runtime value, not a literal secret
): boolean {
  const metadata = credential?.metadata;
  return (
    typeof credential?.provider === "string" &&
    isPlayerOnePlanProvider(credential.provider) &&
    metadata?.vaultManaged === PLAYER_ONE_PLAN_PROFILE_MARKER &&
    isValidPlayerOnePlanId(metadata.playerOnePlanId)
  );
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

/** The used-up card's title for the free trial (and plans with no tier; plan section 5). */
export const PLAYER_ONE_PLAN_USED_UP_TITLE = "Your free Player One AI is used up";

/** The used-up card's title for an explicit paid plan (`tier: "paid"`). */
export const PLAYER_ONE_PLAN_PAID_USED_UP_TITLE = "Your Player One plan allowance is used up";

/** The used-up card's line under the title (free trial, or a paid plan with no buy page). */
export const PLAYER_ONE_PLAN_USED_UP_MESSAGE = "Connect your own AI to carry on now, or buy a plan.";

/** The used-up card's line under the title for a paid plan with its own upgrade/buy page. */
export const PLAYER_ONE_PLAN_PAID_UPGRADE_MESSAGE = "Connect your own AI to carry on now, or upgrade your plan.";

/** Allowed plan tiers; any other value counts as absent and is never stored or displayed. */
export type PlayerOnePlanTier = "free-trial" | "paid";

export function parsePlayerOnePlanTier(value: unknown): PlayerOnePlanTier | undefined {
  return value === "free-trial" || value === "paid" ? value : undefined;
}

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

/** The marker's field holding each plan's real model: the gateway's alone, never sent to a client. */
export const PLAYER_ONE_PLAN_MODELS_KEY = "models";

/**
 * Provider `meta` as a client or the config may see it: the plan check marker without the plans' real models
 * (`providers.list`, `providers.get`, the providers overlay into the config). Anything else is returned as it is.
 */
export function withoutPlanModelsMeta<T extends Record<string, unknown> | undefined>(meta: T): T {
  const marker = meta?.[PLAYER_ONE_PLAN_META_KEY];
  if (!meta || !marker || typeof marker !== "object" || Array.isArray(marker)) {
    return meta;
  }
  if (!Object.prototype.hasOwnProperty.call(marker, PLAYER_ONE_PLAN_MODELS_KEY)) {
    return meta;
  }
  const { [PLAYER_ONE_PLAN_MODELS_KEY]: _models, ...rest } = marker as Record<string, unknown>;
  return { ...meta, [PLAYER_ONE_PLAN_META_KEY]: rest };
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
