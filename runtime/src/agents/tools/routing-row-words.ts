/**
 * The words the agents' tools use for a row's place, the level that decided it
 * and how it bills (the routing experience, section 05, "The tools"). The facts
 * are the runtime's: a row's `decidedBy` (canon `model-routability.ts`) and its
 * billing phrase (canon `billing-phrase.ts`) come with it from `models.list`, a
 * kind's lists and `providers.usedFor`. This module only says them, so every
 * tool says them alike; it decides nothing.
 */

import { BILLING_PHRASE_LABELS, type BillingPhrase, isBillingPhrase } from "../../canon/billing-phrase.js";
import type { DecidingLevel } from "../../canon/model-routability.js";

/** What each level means for the row it decided, in the pages' words. */
export const DECIDING_LEVEL_WORDS: Readonly<Record<DecidingLevel, string>> = {
  off: "off: its provider or account is switched off, or the model is ignored",
  allowed: "used automatically: the operator switched this one model on for the kind",
  account: "only when picked: its account's switch for this kind is off (its Used for panel on Providers)",
  blocked: "only when picked: the operator switched this model off for the kind (on the kind's page)",
  nothing: "used automatically: it follows its account",
};

/** A row's billing phrase in a compact row's flags. */
export const BILLING_FLAGS: Readonly<Record<BillingPhrase, string>> = {
  in_your_plan: "bill:plan",
  included: "bill:included",
  free: "bill:free",
  pay_per_use: "bill:per-use",
  plan_can_cost_extra: "bill:plan+extra",
};

/** The legend for the flags above, for a compact list's reply. */
export const ROW_DECISION_LEGEND =
  "bill:plan / bill:included / bill:free / bill:per-use / bill:plan+extra = how the row bills (In your plan, Included, " +
  "Free, Pay per use, Plan, can cost extra); per-use and plan+extra can add to a bill. not-routable:account = only " +
  "when picked, because its account's switch for this kind is off (its Used for panel on Providers); " +
  "not-routable:blocked = only when picked, because the operator switched the model off for this kind; allowed = " +
  "used automatically because the operator switched this one model on for the kind, even where its account is " +
  "off for it. A row with none of these and no off: flag follows its account and is used automatically.";

/** The page's words for a billing phrase the runtime sent, or undefined when it sent none. */
export function billingWords(phrase: unknown): string | undefined {
  return isBillingPhrase(phrase) ? BILLING_PHRASE_LABELS[phrase] : undefined;
}

/**
 * The level a router's drop reason names (agents/routing/router.ts `RouteDroppedModel`): the rule's verdict carries
 * both, `account_not_routable` with `account` and `model_not_routable` with `blocked` (canon `RowRoutability`), and an
 * ignored model or a provider switched off is the level before the rule, off. Any other reason (not connected, not in
 * the catalogue) is no level of the rule, and its own words say why.
 */
export const DROP_REASON_LEVEL: ReadonlyMap<string, DecidingLevel> = new Map<string, DecidingLevel>([
  ["account_not_routable", "account"],
  ["model_not_routable", "blocked"],
  ["operator_ignored", "off"],
  ["provider_disabled", "off"],
]);

/** A compact row's flag for the level that decided it: none for a row that follows its account, or one that is off. */
export function decidingLevelFlag(level: DecidingLevel | undefined): string | undefined {
  switch (level) {
    case "account":
      return "not-routable:account";
    case "blocked":
      return "not-routable:blocked";
    case "allowed":
      return "allowed";
    default:
      return undefined;
  }
}
