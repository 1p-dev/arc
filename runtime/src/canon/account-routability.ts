/**
 * Canon fact: whether an account may be picked by Player One by itself.
 *
 * Every list of models, and the list of provider accounts, has an automatic
 * order: the routable list. An account that is not routable is never picked
 * automatically and never a failover target, and still serves when it is
 * chosen on purpose (a pin, the first model of a chain, an account named in a
 * chain entry as `provider/model@profile`). Frank, 2026-11-12 and 2026-11-13
 * (private-repo/1p/plans/routable-model-lists, sections 02 and 04).
 *
 * "Automatic" is any choice Player One makes without being told for that use.
 * "On purpose" is a choice the operator or an agent names for that use. This
 * module answers one question and owns nothing else: given the kind of use,
 * the account's own kind and place, and what else could serve, is the account
 * routable, and if not, why.
 *
 * The default (nothing placed by the operator) is the part Frank left open on
 * 2026-11-13, and the build follows the plan's recommendations. Each answer is
 * one constant or one function below, so another answer changes this file and
 * its test and nothing else:
 *
 *   1. {@link apiKeyRoutableByDefault}: when an API key is not routable by
 *      default. Recommendation: only for a kind that a subscription or an
 *      included account also serves.
 *   2. {@link EXISTING_KEYS_TAKE_NEW_DEFAULT}: whether the keys already
 *      connected take that default at the upgrade. Recommendation: yes.
 *   3. {@link PLACED_ROWS_STAY_ROUTABLE}: whether a row the operator wrote
 *      into a chain keeps its key routable when no plan account of that
 *      PROVIDER serves it. Recommendation: yes.
 *
 * Phase 1 covers chat. A kind joins {@link ROUTABLE_KINDS} with its phase.
 */

import type { AccountKind } from "./account-kind.js";

/** The kinds of use that read the rule. Chat first; the others join with their phases. */
export const ROUTABLE_KINDS = ["chat"] as const;
export type RoutableKind = (typeof ROUTABLE_KINDS)[number];

/** Where the operator placed an account. An account never placed has no entry and takes the default. */
export const ACCOUNT_PLACES = ["routable", "not_routable"] as const;
export type AccountPlace = (typeof ACCOUNT_PLACES)[number];

export function isAccountPlace(value: unknown): value is AccountPlace {
  return typeof value === "string" && (ACCOUNT_PLACES as readonly string[]).includes(value);
}

/**
 * Where a row came from. `placed` is a row the operator (or an agent for them)
 * wrote into a list: the default chain, a rule's, an agent's. `default` is a
 * row Player One chose by itself: the implicit default, a pick by need or by
 * role, Auto's candidates.
 */
export type RowOrigin = "placed" | "default";

/** Why an account is not routable, at its own level. */
export type NotRoutableReason =
  /** The operator placed the account in the not-routable list. */
  | "placed_by_operator"
  /** A subscription or included account of the same provider serves, and this key bills per token. */
  | "key_beside_plan"
  /** A plan account of another provider serves the kind, and this key bills per token. */
  | "plan_serves_kind";

export type AccountRoutability = { routable: true } | { routable: false; reason: NotRoutableReason };

/** Default 2: the API keys already connected take the new default at the upgrade, with one notice. */
export const EXISTING_KEYS_TAKE_NEW_DEFAULT = true;

/** Default 3: a row the operator wrote into a chain keeps its key routable unless a plan account of that provider serves it. */
export const PLACED_ROWS_STAY_ROUTABLE = true;

/**
 * Default 1: is an API key routable when the operator has not placed it?
 * Recommendation: only where no plan account can serve the kind. An operator
 * with only API keys sees no change; a key beside a subscription on the same
 * provider, or beside a subscription on another provider that serves the same
 * kind, is kept from automatic use.
 */
export function apiKeyRoutableByDefault(facts: {
  origin: RowOrigin;
  /** A routable subscription or included account of the same provider serves. */
  planBesideOnProvider: boolean;
  /** A subscription or included account of any provider serves the kind. */
  planServesKind: boolean;
}): AccountRoutability {
  if (facts.planBesideOnProvider) {
    return { routable: false, reason: "key_beside_plan" };
  }
  if (facts.origin === "placed" && PLACED_ROWS_STAY_ROUTABLE) {
    return { routable: true };
  }
  if (facts.planServesKind) {
    return { routable: false, reason: "plan_serves_kind" };
  }
  return { routable: true };
}

/**
 * The rule. A place the operator set wins over the default. A plan account, an
 * included account and an account with no kind (a keyless or local endpoint)
 * cost nothing per token and are routable. An API key takes the default.
 */
export function resolveAccountRoutability(params: {
  kind: RoutableKind;
  accountKind: AccountKind | undefined;
  place?: AccountPlace;
  origin: RowOrigin;
  planBesideOnProvider: boolean;
  planServesKind: boolean;
}): AccountRoutability {
  if (params.place === "routable") {
    return { routable: true };
  }
  if (params.place === "not_routable") {
    return { routable: false, reason: "placed_by_operator" };
  }
  if (params.accountKind !== "api") {
    return { routable: true };
  }
  return apiKeyRoutableByDefault({
    origin: params.origin,
    planBesideOnProvider: params.planBesideOnProvider,
    planServesKind: params.planServesKind,
  });
}

/** The reason in a sentence a card, a tool and Simulate print, after the account's name. */
export function describeNotRoutableReason(reason: NotRoutableReason): string {
  switch (reason) {
    case "placed_by_operator":
      return "you kept it out of automatic use";
    case "key_beside_plan":
      return "a subscription on the same provider serves, and this key bills per token";
    case "plan_serves_kind":
      return "a subscription serves chat, and this key bills per token";
  }
}
