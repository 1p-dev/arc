/**
 * Canon fact: whether a MODEL may be picked by Player One by itself, and how
 * that composes with whether its account may (routable model lists plan,
 * phase 3; Frank, 2026-11-12: "each page has two lists ... a provider and a
 * model can each be routable or not").
 *
 * A model the operator placed in the Not routable list on Agent Models is
 * never chosen automatically: not by the default, a role, a need, Auto or a
 * fallback. It still serves when it is chosen on purpose: a chat pinned to it,
 * a model named in one call, the first model of a rule the operator wrote.
 *
 * What serves a call is a model on an account. Each can be not routable, and
 * both must be routable for an automatic choice. {@link resolveRowRoutability}
 * is the ONE place the two meet, so a surface never runs an account filter and
 * a model filter that disagree. The reason is given at the broadest level,
 * account before model, as every other level of the availability family is
 * (canon/RULES.md).
 *
 * The place is the operator's alone. Unlike an account's, it is never decided
 * on the operator's behalf: a model is in the lower list because someone put it
 * there. Moving one UP makes per-token use possible, so an agent may not do it
 * (it can ask: `models` action `ask_pin`, for a pin on one).
 */

import type { NotRoutableReason } from "./account-routability.js";

/** Why a model is not routable: it is in the Not routable list on Agent Models. */
export type ModelNotRoutableReason = "model_placed_not_routable";

/** The level a not-routable verdict lives at: the broader account, or the model. */
export type NotRoutableLevel = "account" | "model";

export type RowRoutability =
  | { routable: true }
  | { routable: false; level: "account"; reason: NotRoutableReason; drop: "account_not_routable" }
  | { routable: false; level: "model"; reason: ModelNotRoutableReason; drop: "model_not_routable" };

/** The drop reasons a not-routable verdict reports as, in the router's and the walk's vocabularies. */
export type NotRoutableDropReason = "account_not_routable" | "model_not_routable";

/**
 * May Player One pick this row by itself? `accountReason` is the account
 * level's answer for the row's provider (absent: routable), and
 * `notRoutableModels` the operator's list of models, as `provider/model` keys.
 * Account before model.
 */
export function resolveRowRoutability(params: {
  modelKey: string;
  accountReason?: NotRoutableReason;
  notRoutableModels: ReadonlySet<string>;
}): RowRoutability {
  if (params.accountReason) {
    return { routable: false, level: "account", reason: params.accountReason, drop: "account_not_routable" };
  }
  if (params.notRoutableModels.has(params.modelKey)) {
    return { routable: false, level: "model", reason: "model_placed_not_routable", drop: "model_not_routable" };
  }
  return { routable: true };
}

/**
 * The rule for a kind that has no account place of its own (image generation,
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
      return "it is in the Not routable list on Agent Models";
  }
}
