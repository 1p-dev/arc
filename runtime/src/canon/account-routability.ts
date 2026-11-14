/**
 * Canon fact: whether an account may be picked by Player One by itself.
 *
 * Every list of models, and the list of provider accounts, has an automatic
 * order: the routable list. An account that is not routable is never picked
 * automatically and never a failover target, and still serves when it is
 * chosen on purpose (a pin, an account named by the user for a chat). Frank,
 * 2026-11-12 and 2026-11-13 (private-repo/1p/plans/routable-model-lists,
 * sections 02 and 04).
 *
 * "Automatic" is any choice Player One makes without being told for that use.
 * "On purpose" is a choice the operator or an agent names for that use.
 *
 * THE PLACE IS DECIDED ONCE (Frank, 2026-11-14: "if there's no other kind then
 * it goes in as routable, ONCE - it doesnt automatically do that.. just when
 * they add it"). When an account is added, {@link placementForNewAccount}
 * answers, and the answer is stored as the account's place
 * (`accountPlace` in the auth profile store). It is never evaluated again:
 * removing the subscription later does not make a key routable, and adding one
 * later does not demote it. Only the operator moves an account. An account with
 * no stored place (a subscription, an included account, a keyless endpoint, a
 * key added by a path that bypasses the store's add) is routable.
 *
 * When nothing routable can serve, routing does not fall back to a not-routable
 * account: the chat's model control reads "Select a model" and the person picks
 * one, which pins it for that chat; any other turn fails with a card naming the
 * fix.
 *
 * The three answers Frank gave are each one function or constant here, so
 * another answer changes this file and its test and nothing else:
 *
 *   1. {@link placementForNewAccount}: an API key added where no other account
 *      serves the kind goes in routable; where a subscription or included
 *      account serves it, in not routable.
 *   2. {@link EXISTING_KEYS_TAKE_NEW_DEFAULT}: the keys already connected are
 *      placed once at the upgrade by the same rule, with one notice.
 *   3. {@link CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE}: at the upgrade, a key whose
 *      provider an operator-written chain already names goes in routable.
 *
 * Phase 1 covers chat. A kind joins {@link ROUTABLE_KINDS} with its phase.
 */

import type { AccountKind } from "./account-kind.js";

/** The kinds of use that read the rule. Chat first; the others join with their phases. */
export const ROUTABLE_KINDS = ["chat"] as const;
export type RoutableKind = (typeof ROUTABLE_KINDS)[number];

/** Where an account was placed. An account never placed has no entry and is routable. */
export const ACCOUNT_PLACES = ["routable", "not_routable"] as const;
export type AccountPlace = (typeof ACCOUNT_PLACES)[number];

export function isAccountPlace(value: unknown): value is AccountPlace {
  return typeof value === "string" && (ACCOUNT_PLACES as readonly string[]).includes(value);
}

/** Why an account is not routable: it was placed in the not-routable list, when it was added or since. */
export type NotRoutableReason = "placed_not_routable";

export type AccountRoutability = { routable: true } | { routable: false; reason: NotRoutableReason };

/** Answer 2: the API keys already connected are placed once at the upgrade, by the same rule, with one notice. */
export const EXISTING_KEYS_TAKE_NEW_DEFAULT = true;

/** Answer 3: at the upgrade, a key whose provider an operator-written chain names stays routable. */
export const CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE = true;

/** The rule for a stored place: the operator's (or the add-time) placement is the whole answer. */
export function resolveAccountRoutability(params: { kind: RoutableKind; place?: AccountPlace }): AccountRoutability {
  return params.place === "not_routable" ? { routable: false, reason: "placed_not_routable" } : { routable: true };
}

/**
 * Answer 1: where a newly added account goes. A subscription, an included
 * account and a keyless endpoint are routable. An API key is routable when no
 * other connected account serves chat on a plan, and not routable when one
 * does. A key for a provider that serves no chat is routable (the place only
 * matters for chat). Decided once, when the account is added.
 */
export function placementForNewAccount(facts: {
  accountKind: AccountKind | undefined;
  /** The account's provider has chat models. */
  servesChat: boolean;
  /** A subscription or included account, other than this one, serves chat. */
  otherPlanAccountServesChat: boolean;
}): AccountPlace {
  if (facts.accountKind !== "api" || !facts.servesChat) {
    return "routable";
  }
  return facts.otherPlanAccountServesChat ? "not_routable" : "routable";
}

/** The same rule at the upgrade, for a key already connected: a provider an operator-written chain names stays routable. */
export function placementAtUpgrade(facts: {
  accountKind: AccountKind | undefined;
  servesChat: boolean;
  otherPlanAccountServesChat: boolean;
  providerNamedInWrittenChain: boolean;
}): AccountPlace {
  if (!EXISTING_KEYS_TAKE_NEW_DEFAULT) {
    return "routable";
  }
  if (CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE && facts.providerNamedInWrittenChain) {
    return "routable";
  }
  return placementForNewAccount(facts);
}

/** The reason in a sentence a card, a tool and Simulate print. */
export function describeNotRoutableReason(reason: NotRoutableReason): string {
  switch (reason) {
    case "placed_not_routable":
      return "it was kept out of automatic use, when it was added or since";
  }
}
