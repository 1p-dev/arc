/**
 * Canon fact: whether a MODEL may be picked by Player One by itself for a kind,
 * and how that composes with whether its account may (routable model lists
 * plan, phase 3, and the routing experience, section 05; Frank, 2026-11-12 and
 * 2026-11-14).
 *
 * A MODEL HAS ITS OWN SWITCH for each kind, stored apart from the kind's order
 * (a drag never sets one): "always" (the operator ALLOWED it, so it is used
 * automatically even when its account is kept out for the kind), "never" (the
 * operator BLOCKED it, so it is only used when chosen on purpose) or "off" (the
 * operator TURNED IT OFF for the kind, so it serves nothing there, chosen on
 * purpose or not; Frank, 2026-11-15: "a 'turn off' or something - so you can
 * stop it being in the 'only when you pick it' list"). A model nobody touched
 * follows its account, and so does one a provider adds later. Off is per kind:
 * the model's other kinds are untouched. Chat has no off of its own: a chat
 * model the operator never wants is ignored, which is off for every kind.
 *
 * What serves a call is a model on an account. {@link resolveRowRoutability} is
 * the ONE place the levels meet, so a surface never runs an account filter and
 * a model filter that disagree. The first line that answers wins:
 *
 *   1. OFF: its provider or account is switched off, the model is ignored, or
 *      the operator turned the model off for this kind. It serves nothing,
 *      picked or not. This level is the availability family's
 *      (`availability.ts`) and the caller's (the kind resolver reads the "off"
 *      switch, `agents/routing/kind-resolver.ts`), since it is not a place;
 *      {@link DecidingLevel} names it so a row can say it decided.
 *   2. ALLOWED: the operator allowed this model: automatic, even when its
 *      account is kept out for the kind, as long as that account cannot bill
 *      (below: an account that bills needs its own yes for the kind).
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
 * NOTHING THAT CAN BILL IS USED AUTOMATICALLY UNTIL THE OPERATOR SAID YES FOR
 * THAT USE (Frank, 2026-11-16). The yes for a use is the account's place for
 * the kind: the last step of adding it, the `account-place` card, or its Used
 * for switch. A model's "always" switch lifts a kept-out account only when that
 * account cannot add to a bill (a plan, an included account, a free or fixture
 * provider): an allowed model whose kept-out account bills is NOT routable, at
 * the account level, and the verdict says `needsOk` so every surface shows
 * "Needs your OK" with the way to allow the account for the kind. Allowing a
 * model places its account from 4.0.34, so this holds the switches stored
 * before that (mai's xAI image row) and any other way the two came apart. An
 * answer that does not say whether the account can bill is read as one that
 * can: the guarantee fails closed. A model chosen on purpose for one call (a
 * pin, a named model) is not asked this: that choice is the consent for it.
 *
 * The switch is the operator's alone. Unlike an account's, it is never decided
 * on the operator's behalf. Moving a model UP makes per-token use possible, so
 * an agent may not do it (it can ask: `models` action `ask_pin`, for a pin on
 * one); blocking is free, and so is turning one off. Turning one back on is the
 * operator's, on the kind's page.
 *
 * It still serves when it is chosen on purpose: a chat pinned to it, a model
 * named in one call, the first model of a rule the operator wrote.
 */

import type { NotRoutableReason } from "./account-routability.js";
import type { RoutingKind } from "./routing-kinds.js";

/**
 * A model's own switch for a kind: allowed ("always"), blocked ("never") or
 * turned off ("off"). A model nobody touched has none.
 */
export const MODEL_SWITCHES = ["always", "never", "off"] as const;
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
  | {
      routable: false;
      level: "account";
      decidedBy: "account";
      reason: NotRoutableReason;
      drop: "account_not_routable";
      /**
       * The operator allowed the model, but its account was never allowed for the kind and it can bill: held until
       * the operator allows the account for the kind ("Needs your OK"). Absent for a plain kept-out account.
       */
      needsOk?: true;
      /**
       * Every account that could serve the row is off in Arc (switched off in its account window, Use in Arc,
       * T-1206): the row serves nothing, picked or not, and no allowed model lifts it. A surface says so
       * (`not_used_in_arc`) rather than "used only when you pick them". Absent for an account kept out by its place.
       */
      notUsedInArc?: true;
    }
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
 * `accountCanBill` whether the accounts that keep it out can add to a bill
 * (absent: read as they can), `accountNotUsedInArc` whether they are all off in
 * Arc (the verdict then says `notUsedInArc`, and nothing lifts it), `allowedModels` and `blockedModels` the
 * operator's switches for the kind, as `provider/model` keys (a kind whose rows
 * are not models keys them as its resolver does). Off is the caller's, before
 * this: a model switched "off" for the kind never reaches it.
 */
export function resolveRowRoutability(params: {
  kind: RoutingKind;
  modelKey: string;
  accountReason?: NotRoutableReason;
  accountCanBill?: boolean;
  /** With `accountReason`: every account that keeps the row out is off in Arc, which nothing lifts. */
  accountNotUsedInArc?: boolean;
  allowedModels?: ReadonlySet<string>;
  blockedModels?: ReadonlySet<string>;
}): RowRoutability {
  const allowed = params.allowedModels?.has(params.modelKey) === true;
  const notUsedInArc = Boolean(params.accountReason) && params.accountNotUsedInArc === true;
  if (allowed && (!params.accountReason || (params.accountCanBill === false && !notUsedInArc))) {
    return { routable: true, decidedBy: "allowed" };
  }
  if (params.accountReason) {
    return {
      routable: false,
      level: "account",
      decidedBy: "account",
      reason: params.accountReason,
      drop: "account_not_routable",
      ...(notUsedInArc ? { notUsedInArc: true as const } : allowed ? { needsOk: true as const } : {}),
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
 * The reason a kept-out row is passed over, as the router's drops and the walk's trace carry it: an account off in Arc
 * is `not_used_in_arc` (it serves nothing, picked or not), never `account_not_routable` ("used only when you pick
 * them"), which would tell the operator the opposite of the truth.
 */
export function rowDropReason(
  verdict: Exclude<RowRoutability, { routable: true }>,
): NotRoutableDropReason | "not_used_in_arc" {
  return verdict.level === "account" && verdict.notUsedInArc ? "not_used_in_arc" : verdict.drop;
}

/** Why an allowed row is held for the operator's OK, in a sentence a log, a tool and Simulate print. */
export function describeNeedsOk(kind: RoutingKind): string {
  return `account not allowed for ${kind}`;
}

/** The model-level reason in a sentence a card, a tool and Simulate print. */
export function describeModelNotRoutableReason(reason: ModelNotRoutableReason): string {
  switch (reason) {
    case "model_placed_not_routable":
      return "the operator blocked it for this kind";
  }
}
