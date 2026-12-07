// Picking a model by need, for this instance and its accounts: the one place
// every consumer asks.
//
// A background job that is not the chat itself (Fold's summaries, a chat
// title, search ranking) runs on a model picked for what it needs, `fast` or
// `cheap`, instead of the chat's model. The catalogue ranks a provider's rows
// (`curatedPicksForNeed` in catalog/curated-models.ts, called from here and
// nowhere else); this module supplies what only the instance knows: which
// account the job runs on, whether that account is served on a plan, and the
// operator's own choice (`agents.defaults.modelPicks`).
//
// A pick stays on the account the job's chat uses (the operator's ruling,
// 2026-09-25: "we pick that default based on whatever account the session is
// using, so we dont start using other accounts without them knowing"): the
// ranking covers that account's provider only, and the pick carries its auth
// profile. Only the operator's own choices cross accounts: a routing rule
// (the router's tier above the need), and `agents.defaults.modelPicks`.
//
// When the account has no row that clears the need's floors, a job inside a
// chat the operator is using runs on the session's own model at its own level
// (`source: "session-model"`, with the reason). A job no person watches never
// falls onto an account whose terms rule out background use
// (`account.unattended: false`): it gets no pick, with the reason, and never
// another account.

import { formatChainEntry, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { curatedPicksForNeed, curatedProviderAccount, type RankedModelNeed } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { accountPlanZeroesCost } from "./account-plan-predicate.js";
import { accountUseRefusal } from "./auth-profiles/account-use-refusal.js";
import { accountOwnerBillingSetting } from "./auth-profiles/owner-billing-read.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { normalizeProviderId } from "./provider-id.js";
import { isSubscriptionServedByStore } from "./subscription-served.js";

/** How many entries a need's chain carries: a primary and two fallbacks, as the implicit default does. */
export const NEED_CHAIN_CAP = 3;

/** A provider and model, as the rest of the runtime names one. */
export type NeedModelRef = { provider: string; model: string };

/** The level vocabulary a chain entry carries (canon/chain-entry.ts). */
type NeedThinkLevel = ReturnType<typeof splitTrailingThinkingLevel>["thinking"];

/** The account a job runs on: its provider, and the auth profile when one is pinned. */
export type NeedAccount = { provider: string; profileId?: string };

/** One model a pick names, with the level it runs at (absent: the model's own default) and optional `@profileId` pin. */
export type NeedPickEntry = { ref: NeedModelRef; thinking?: NonNullable<NeedThinkLevel>; profileId?: string };

/** A pick that names a model. */
export type NeedPicked = NeedPickEntry & {
  need: RankedModelNeed;
  account: NeedAccount;
  /** The rest of the chain, on the same account (modelPicks may lead from another). */
  fallbacks: NeedPickEntry[];
  /**
   * Where the model came from: the catalogue's ranking of the account's rows;
   * the operator's `agents.defaults.modelPicks`; or the session's own model,
   * when the account had nothing for the need (`fellBack` says why).
   */
  source: "catalogue" | "modelPicks" | "session-model";
  fellBack?: string;
};

/** No pick: a job no person watches, on an account whose terms rule out background use, or nothing at all to run. */
export type NeedRefused = {
  need: RankedModelNeed;
  account?: NeedAccount;
  ref?: undefined;
  source: "none";
  /** Why, in a sentence an operator can act on. */
  refused: string;
  /**
   * `background-use`: a job no person watches, on an account whose terms rule it out. `no-model`: the account has
   * nothing for the need (it is not connected, none clears its floors, or none is used automatically) and the job
   * names no model of its own, which only a caller that names an account without its model (Simulate) meets: a job in a chat names the
   * chat's model and runs on it.
   */
  refusedBy: "background-use" | "no-model";
};

export type NeedPick = NeedPicked | NeedRefused;

/**
 * How long a provider's plan answer is reused. A need is resolved for every
 * Fold summary; an account connected or signed out is seen within this window.
 */
const PLAN_ANSWER_TTL_MS = 10_000;

const planAnswers = new Map<string, { onPlan: boolean; at: number }>();

function authProfileStore(): {
  profiles?: Record<string, unknown>;
  ownerBilling?: Record<string, import("../canon/owner-billing.js").OwnerBillingSetting>;
} {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    // Unreadable auth state classifies nothing as plan-served, as isSubscriptionServed does.
    return {};
  }
}

/**
 * Whether the account is served on a plan here, from the auth profile store
 * the runtime already holds in memory, never a file read of this module's own:
 * the need tier runs on the turn path. With a profile, that credential's own
 * answer (`accountPlanZeroesCost`); without one, the provider's.
 */
function accountServedOnPlan(account: NeedAccount, now: number): boolean {
  const key = `${account.provider}|${account.profileId ?? ""}`;
  const cached = planAnswers.get(key);
  if (cached && now - cached.at < PLAN_ANSWER_TTL_MS) {
    return cached.onPlan;
  }
  const store = authProfileStore();
  const credential = account.profileId ? store.profiles?.[account.profileId] : undefined;
  const onPlan =
    credential && typeof credential === "object"
      ? accountPlanZeroesCost(
          account.provider,
          credential as { type?: unknown },
          account.profileId ? accountOwnerBillingSetting(store, account.profileId) : undefined,
        )
      : isSubscriptionServedByStore(account.provider, store);
  planAnswers.set(key, { onPlan, at: now });
  return onPlan;
}

/** The operator's own pick for a need (`agents.defaults.modelPicks`), as written, or undefined. */
export function configuredModelPick(cfg: PlayerOneConfig | undefined, need: RankedModelNeed): string | undefined {
  const entry = cfg?.agents?.defaults?.modelPicks?.[need];
  const trimmed = typeof entry === "string" ? entry.trim() : "";
  return trimmed || undefined;
}

function entryOf(raw: string): NeedPickEntry | undefined {
  const { ref: text, thinking } = splitTrailingThinkingLevel(raw);
  const { model: bare, profile } = splitTrailingAuthProfile(text);
  const slash = bare.indexOf("/");
  if (slash <= 0 || slash === bare.length - 1) {
    return undefined;
  }
  const profileId = profile?.trim() || undefined;
  return {
    ref: { provider: bare.slice(0, slash).trim(), model: bare.slice(slash + 1).trim() },
    ...(thinking ? { thinking } : {}),
    ...(profileId ? { profileId } : {}),
  };
}

const sameRef = (a: NeedModelRef, b: NeedModelRef) =>
  normalizeProviderId(a.provider) === normalizeProviderId(b.provider) && a.model === b.model;

/**
 * The model a need picks for a job on this account, with the level it runs at
 * and its fallbacks on the same account.
 *
 *   - `agents.defaults.modelPicks` leads when set, from whichever account it
 *     names: the operator chose it.
 *   - Otherwise the catalogue's ranking of the account's rows
 *     (`curatedPicksForNeed` on its provider, costing 0 when the account is on
 *     a plan), each at the effort a pick runs it at.
 *   - With nothing there (no row clears the need's floors, the provider is not
 *     graded, or its terms rule out background use): an attended job runs on
 *     `sessionModel`, the session's own model at its own level; an unattended
 *     job on an account whose terms rule out background use gets no pick;
 *     any other unattended job runs on `sessionModel` too.
 *
 * `usable` drops what cannot serve here (a flagged model, an unconnected
 * provider); the caller knows which. `routable` drops, from the catalogue's
 * ranking only, a row the one rule keeps out of automatic use on the job's
 * account (canon/model-routability.ts, asked by the router's need tier): a
 * need is a choice Player One makes by itself, and the operator's own
 * `modelPicks` row and the session's own model are not. Never another
 * account's row.
 */
export function pickFor(
  need: RankedModelNeed,
  params: {
    cfg: PlayerOneConfig | undefined;
    account: NeedAccount;
    /** The model the job's session runs on, and its level: the fallback. */
    sessionModel?: NeedPickEntry;
    /** A job inside a chat the operator is using; false for one no person watches. */
    attended: boolean;
    usable?: (ref: NeedModelRef) => boolean;
    routable?: (ref: NeedModelRef) => boolean;
    now?: number;
  },
): NeedPick {
  const account = { ...params.account, provider: normalizeProviderId(params.account.provider) };
  const usable = params.usable ?? (() => true);
  const routable = params.routable ?? (() => true);
  // The provider's terms, and for a job no person watches, the account's own "Unattended work" switch (T-1206).
  const providerBarred = curatedProviderAccount(account.provider)?.unattended === false;
  const switchedOff = !params.attended && accountUnattendedSwitchedOff(account.profileId);
  const barred = providerBarred || switchedOff;
  // The account's rows that clear the need and can serve here, then those the rule lets run by themselves.
  const graded: NeedPickEntry[] = barred
    ? []
    : curatedPicksForNeed(need, {
        providers: [account.provider],
        servedOnPlan: new Set(accountServedOnPlan(account, params.now ?? Date.now()) ? [account.provider] : []),
      }).flatMap((pick) => {
        const entry = entryOf(formatChainEntry(`${pick.provider}/${pick.id}`, pick.effort));
        return entry && usable(entry.ref) ? [entry] : [];
      });
  const ranked = graded.filter((entry) => routable(entry.ref));

  const configured = configuredModelPick(params.cfg, need);
  const operatorEntry = configured ? entryOf(configured) : undefined;
  if (operatorEntry && usable(operatorEntry.ref)) {
    return {
      ...operatorEntry,
      need,
      account,
      fallbacks: ranked.filter((entry) => !sameRef(entry.ref, operatorEntry.ref)).slice(0, NEED_CHAIN_CAP - 1),
      source: "modelPicks",
    };
  }

  const [first, ...rest] = ranked;
  if (first) {
    return { ...first, need, account, fallbacks: rest.slice(0, NEED_CHAIN_CAP - 1), source: "catalogue" };
  }

  const why =
    switchedOff && !providerBarred
      ? `this ${account.provider} account's "Unattended work" switch is off`
      : barred
        ? `${account.provider}'s terms don't allow background use`
        : graded.length > 0
          ? `none of ${account.provider}'s models for the ${need} need is used automatically on this account`
          : `${account.provider} has no model that clears the ${need} need's floors`;
  if (barred && !params.attended) {
    return { need, account, source: "none", refused: why, refusedBy: "background-use" };
  }
  if (params.sessionModel) {
    return { ...params.sessionModel, need, account, fallbacks: [], source: "session-model", fellBack: why };
  }
  return {
    need,
    account,
    source: "none",
    refused: `${why}, and the job names no model of its own to run on (a job in a chat runs on the chat's own model)`,
    refusedBy: "no-model",
  };
}

/**
 * Whether a job may run on this account at all: an attended one may, and so
 * may an unattended one unless the provider's terms rule out background use
 * or the account's own "Unattended work" switch is off (T-1206).
 */
export function accountAllowsJob(provider: string, attended: boolean, profileId?: string): boolean {
  return (
    attended ||
    (curatedProviderAccount(normalizeProviderId(provider))?.unattended !== false &&
      !accountUnattendedSwitchedOff(profileId))
  );
}

/** Whether the account named is switched off for unattended work (`accountUse`, step 2's reader); none named: no. */
function accountUnattendedSwitchedOff(profileId: string | undefined): boolean {
  const id = profileId?.trim();
  if (!id) {
    return false;
  }
  const store = authProfileStore();
  if (!store.profiles) {
    return false;
  }
  return accountUseRefusal(store as AuthProfileStore, id, { unattended: true }) === "not_for_unattended";
}

/** The cheapest pick for a job on this account (`pickFor("cheap", ...)`). */
export function cheapestFor(account: NeedAccount, params: Omit<Parameters<typeof pickFor>[1], "account">): NeedPick {
  return pickFor("cheap", { ...params, account });
}

/** The fastest pick for a job on this account (`pickFor("fast", ...)`). */
export function fastestFor(account: NeedAccount, params: Omit<Parameters<typeof pickFor>[1], "account">): NeedPick {
  return pickFor("fast", { ...params, account });
}

/** A pick's chain in the chain-entry grammar (`<provider>/<model>[@<profile>][<level>]`), primary first. */
export function pickChainEntries(pick: NeedPicked): string[] {
  return [pick, ...pick.fallbacks].map((entry) => {
    const base = `${entry.ref.provider}/${entry.ref.model}`;
    const withProfile = entry.profileId ? `${base}@${entry.profileId}` : base;
    return formatChainEntry(withProfile, entry.thinking);
  });
}

/**
 * A job no person watches, refused because its account's terms rule out
 * background use. A configuration answer, not a fault: retrying changes
 * nothing, so an HTTP surface answers it as a client error (403), never 5xx.
 */
export class BackgroundUseRefusedError extends Error {
  readonly code = "background_use_not_allowed";

  constructor(message: string) {
    super(message);
    this.name = "BackgroundUseRefusedError";
  }
}

export function isBackgroundUseRefused(err: unknown): err is BackgroundUseRefusedError {
  return err instanceof BackgroundUseRefusedError;
}

/** Drop cached plan answers immediately when the operator changes account billing. */
export function clearModelPicksPlanCache(): void {
  planAnswers.clear();
}

/** @internal -- unit tests only */
export function resetModelPicksForTests(): void {
  planAnswers.clear();
}
