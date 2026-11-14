/**
 * Canon fact: whether a MODEL may be picked by Player One by itself for a kind,
 * and how that composes with whether its account may (routable model lists
 * plan, phase 3, and the routing experience, section 05; Frank, 2026-11-12 and
 * 2026-11-14).
 *
 * A MODEL HAS ITS OWN SWITCH for each kind, stored apart from the kind's order
 * (a drag never sets one): "always" (the operator ALLOWED it, so it is used
 * automatically even when its account is kept out for the kind) or "never" (the
 * operator BLOCKED it, so it is only used when chosen on purpose). A model
 * nobody touched follows its account, and so does one a provider adds later.
 *
 * What serves a call is a model on an account. {@link resolveRowRoutability} is
 * the ONE place the levels meet, so a surface never runs an account filter and
 * a model filter that disagree. The first line that answers wins:
 *
 *   1. OFF: its provider or account is switched off, or the model is ignored.
 *      It serves nothing, picked or not. This level is the availability
 *      family's (`availability.ts`) and the caller's, since it is not a place;
 *      {@link DecidingLevel} names it so a row can say it decided.
 *   2. ALLOWED: the operator allowed this model: automatic, even when its
 *      account is kept out for the kind.
 *   3. ACCOUNT: its account is kept out for the kind: only when picked, and the
 *      reason is the account's.
 *   4. BLOCKED: the operator blocked this model: only when picked, and the
 *      reason is the model's.
 *   5. Nothing above: automatic.
 *
 * The order of 2 and 3 is the one change from the phase 3 rule, which asked the
 * account first: an allowed model on a kept-out key is chosen by Auto. A model
 * both allowed and blocked is read as allowed, but the store holds one switch
 * for a model, so it cannot be both.
 *
 * The switch is the operator's alone. Unlike an account's, it is never decided
 * on the operator's behalf. Moving a model UP makes per-token use possible, so
 * an agent may not do it (it can ask: `models` action `ask_pin`, for a pin on
 * one); blocking is free.
 *
 * It still serves when it is chosen on purpose: a chat pinned to it, a model
 * named in one call, the first model of a rule the operator wrote.
 */

import type { NotRoutableReason } from "./account-routability.js";
import type { RoutingKind } from "./routing-kinds.js";

/** A model's own switch: allowed ("always") or blocked ("never"). A model nobody touched has none. */
export const MODEL_SWITCHES = ["always", "never"] as const;
export type ModelSwitch = (typeof MODEL_SWITCHES)[number];

export function isModelSwitch(value: unknown): value is ModelSwitch {
  return typeof value === "string" && (MODEL_SWITCHES as readonly string[]).includes(value);
}

/** Why a model is not routable: the operator blocked it for the kind. */
export type ModelNotRoutableReason = "model_placed_not_routable";

/** The level a not-routable verdict lives at: the broader account, or the model. */
export type NotRoutableLevel = "account" | "model";

/**
 * The level that decided a row, in the order the rule asks them. `off` is
 * decided before the rule is asked; `nothing` is "nothing above answered", so
 * the row is automatic.
 */
export const DECIDING_LEVELS = ["off", "allowed", "account", "blocked", "nothing"] as const;
export type DecidingLevel = (typeof DECIDING_LEVELS)[number];

export type RowRoutability =
  | { routable: true; decidedBy: "allowed" | "nothing" }
  | { routable: false; level: "account"; decidedBy: "account"; reason: NotRoutableReason; drop: "account_not_routable" }
  | {
      routable: false;
      level: "model";
      decidedBy: "blocked";
      reason: ModelNotRoutableReason;
      drop: "model_not_routable";
    };

/** The drop reasons a not-routable verdict reports as, in the router's and the walk's vocabularies. */
export type NotRoutableDropReason = "account_not_routable" | "model_not_routable";

/**
 * May Player One pick this row by itself, for this kind? `accountReason` is the
 * account level's answer for the row's provider and kind (absent: routable),
 * `allowedModels` and `blockedModels` the operator's switches for the kind, as
 * `provider/model` keys (a kind whose rows are not models keys them as its
 * resolver does). Off is the caller's, before this.
 */
export function resolveRowRoutability(params: {
  kind: RoutingKind;
  modelKey: string;
  accountReason?: NotRoutableReason;
  allowedModels?: ReadonlySet<string>;
  blockedModels?: ReadonlySet<string>;
}): RowRoutability {
  if (params.allowedModels?.has(params.modelKey)) {
    return { routable: true, decidedBy: "allowed" };
  }
  if (params.accountReason) {
    return {
      routable: false,
      level: "account",
      decidedBy: "account",
      reason: params.accountReason,
      drop: "account_not_routable",
    };
  }
  if (params.blockedModels?.has(params.modelKey)) {
    return {
      routable: false,
      level: "model",
      decidedBy: "blocked",
      reason: "model_placed_not_routable",
      drop: "model_not_routable",
    };
  }
  return { routable: true, decidedBy: "nothing" };
}

/**
 * RETIRED BY THE ROUTING EXPERIENCE, kept for the two kind files that still
 * read it until they ask the stored place (lane 3 deletes it, and the upgrade
 * `migrations/2026-11-14-account-places-per-kind.ts` carries its own frozen
 * copy of the derivation): the rule for a kind that has no account place of its
 * own (image generation,
 * image description; routable model lists plan, phase 5): an API key is not
 * routable for a kind another connected account also serves, unless the
 * operator put that exact row in the routable list. It is the same answer
 * `placementForNewAccount` gives a key added beside a plan, asked of the kind
 * and not of chat, so a key the add-time rule never placed (one that was
 * switched off at the upgrade, or whose provider serves no chat) reads the same
 * as one it did. A kind no plan account serves (decision models, web search,
 * video description, transcription) never asks it: its keys are routable.
 *
 * The operator's word is a row: a model seeded from an old pick, or placed by
 * hand, is theirs for that model alone, never for the provider's other rows.
 * `accountReason` of {@link resolveRowRoutability} takes the answer.
 */
export function keyKeptOutOfKind(facts: {
  /** The row runs on an API key: every account that could serve its provider bills per token. */
  paidPerUse: boolean;
  /** Another connected account, a subscription or an included one, serves this kind. */
  planServesKind: boolean;
  /** The operator put this exact row in the kind's routable list. */
  placedByOperator: boolean;
}): NotRoutableReason | undefined {
  return facts.paidPerUse && facts.planServesKind && !facts.placedByOperator ? "placed_not_routable" : undefined;
}

/** The model-level reason in a sentence a card, a tool and Simulate print. */
export function describeModelNotRoutableReason(reason: ModelNotRoutableReason): string {
  switch (reason) {
    case "model_placed_not_routable":
      return "the operator blocked it for this kind";
  }
}
