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

/** The model-level reason in a sentence a card, a tool and Simulate print. */
export function describeModelNotRoutableReason(reason: ModelNotRoutableReason): string {
  switch (reason) {
    case "model_placed_not_routable":
      return "it is in the Not routable list on Agent Models";
  }
}
