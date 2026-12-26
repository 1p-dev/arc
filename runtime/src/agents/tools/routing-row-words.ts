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
  off: "off: its provider or account is switched off, the model is ignored, or the operator turned it off for the kind (on the kind's page)",
  allowed: "used automatically: the operator switched this one model on for the kind",
  account: "only when picked: its account's switch for this kind is off (its Used for panel on Accounts)",
  blocked: "only when picked: the operator switched this model off for the kind (on the kind's page)",
  nothing: "used automatically: it follows its account",
};

/**
 * A row the catalogue marks `manualOnly` (picked by name, never by Auto, a need or a router's automatic lists). It
 * says so whichever level decided it: a row that "follows its account" is still not used automatically. The
 * `models.list` row carries `manualOnly` from the catalogue row it matches (a router row included).
 */
export const BY_HAND_ONLY_WORDS =
  "only when picked: the catalogue marks this model by hand only, so Auto, a need and the router's automatic lists never choose it";

/** The compact flag for a row the catalogue marks by hand only. */
export const BY_HAND_ONLY_FLAG = "by-hand-only";

/** The words for a row's deciding level, or the by-hand-only words when the catalogue marks the row so (and it is not off). */
export function decidingLevelWords(level: DecidingLevel, manualOnly: boolean | undefined): string {
  return manualOnly === true && level !== "off" ? BY_HAND_ONLY_WORDS : DECIDING_LEVEL_WORDS[level];
}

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
  "when picked, because its account's switch for this kind is off (its Used for panel on Accounts), or the model can add to a bill and has no yes of its own; " +
  "not-routable:blocked = only when picked, because the operator switched the model off for this kind; allowed = " +
  "used automatically because the operator switched this one model on for the kind, even where its account is " +
  "off for it, as long as that account cannot bill; needs-ok = the operator switched it on, but its account bills " +
  "and was never allowed for this kind: nothing uses it, and a call or a pin of yours that names it is refused too, " +
  "until the operator allows the account for the kind (providers use_for, never ask_pin; the operator's own pick " +
  "still runs), or the model itself where its account is on and only the model waits (models allow). by-hand-only = the catalogue marks the model so: Auto, a need and the router's automatic lists never " +
  "choose it, whatever its account says; it still serves when picked. A row with none of these and no off: flag " +
  "follows its account and is used automatically.";

/** The flag for a row the operator allowed whose account bills and was never allowed for the kind (canon `needsOk`). */
export const NEEDS_OK_FLAG = "needs-ok";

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
  // An account off in Arc serves nothing, picked or not: the level before the rule, as a provider switched off is.
  ["not_used_in_arc", "off"],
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

// ── An agent's choice of a model outside routing (canon/agent-model-choice.ts) ──

/** The instance switch, by the name the page gives it. */
export const AGENTS_MAY_ASK_SWITCH_NAME = "Agents can ask to use models outside routing";

/** One line for a tool's description: the rule an agent follows before it chooses a model outside routing. */
export const OUTSIDE_ROUTING_TOOL_RULE =
  "Do not choose a model used only when picked (flagged not-routable: its account's switch for the kind is off on " +
  "Accounts, or the operator switched the model off) unless the operator asked for it: it may bill per use. You can " +
  `choose one only while the operator's switch "${AGENTS_MAY_ASK_SWITCH_NAME}" is on (it is off unless the operator ` +
  "turned it on): when the operator's recorded words name the model or its provider it goes ahead, and the answer " +
  "carries a billing warning; otherwise the operator is asked on a card. Their recorded words are their own message " +
  "in this turn, a scheduled job they wrote (in that job's run), and, inside an arc they approved, the brief and " +
  "directives your manager pinned to you; Arc reads them itself. Nothing else counts: not a job an agent " +
  "made or changed, a directive outside an approved arc, or any other file. " +
  "With the switch off you cannot, and the operator picks it in the model picker. Routing, Auto and fallbacks never " +
  "choose such a model by themselves.";

/** The `instruction` param's words, after the tool's own actions: which of the operator's recorded words to read. */
export const OUTSIDE_ROUTING_INSTRUCTION_PARAM =
  "which recorded operator words to check ('message', 'pins', or omit to check both). Anything else asks the operator on a card.";

/**
 * The warning a tool's answer carries whenever an agent's choice lands on a
 * model outside routing, whether it went ahead because the operator named it
 * or it asked on a card: it bills per token, it is not to be done unasked, and
 * where the switch stands.
 */
export function outsideRoutingWarning(params: {
  subject: string;
  agentsMayAsk: boolean;
  toldBy?: string;
  /** When explicitly false (in-plan/included/free account), omit any "may bill per use" billing language. */
  canBill?: boolean;
}): string {
  const [why, billingClause] =
    params.canBill === false
      ? ["or the operator switched the model off", ""]
      : [
          "the operator switched the model off, or it can add to a bill and has no yes of its own",
          ", and it may bill per use",
        ];
  return [
    `${params.subject} is used only when picked: Arc does not use it by itself (its account's switch for the kind is ` +
      `off on Accounts, ${why})${billingClause}.`,
    "Do not choose a model like this unless the operator asked for it.",
    params.toldBy ? `You chose it because ${params.toldBy} names it.` : undefined,
    params.agentsMayAsk
      ? `The operator has allowed agents to ask for models outside routing ("${AGENTS_MAY_ASK_SWITCH_NAME}" is on).`
      : `The operator has not allowed agents to ask for models outside routing ("${AGENTS_MAY_ASK_SWITCH_NAME}" is off).`,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The refusal while the switch is off: no card, and where the operator chooses
 * or enables the model. Only mentions billing when `canBill !== false`. Pass
 * `page` for non-chat kinds (which have no chat model picker) so the message
 * points at the kind's Admin routing page instead.
 */
export function outsideRoutingSwitchOffRefusal(subject: string, opts?: { canBill?: boolean; page?: string }): string {
  const billingPhrase = opts?.canBill === false ? "" : " and may bill per use";
  if (opts?.page) {
    return (
      `${subject} is used only when picked${billingPhrase}, and the operator has not allowed agents ` +
      `to ask for it ("${AGENTS_MAY_ASK_SWITCH_NAME}" is off), so no agent can choose it and no card can ask. ` +
      `The operator can enable it on ${opts.page} (Admin). Nothing was asked.`
    );
  }
  return (
    `Not changed: ${subject} is used only when picked${billingPhrase}, and the operator has not allowed agents ` +
    `to ask for it ("${AGENTS_MAY_ASK_SWITCH_NAME}" is off), so no agent can choose it and no card can ask. ` +
    "The operator can pick it in the model picker. Nothing was asked."
  );
}

/**
 * How an agent gets the operator's yes to a model that waits for one of its own: the model's card, or `onPage` (what the
 * operator does there) alone while agents may not ask.
 */
export function ownYesWay(params: { key: string; kind: string; onPage: string; agentsMayAsk: boolean }): string {
  return params.agentsMayAsk
    ? `Ask them with models(action=allow, model="${params.key}", kind="${params.kind}", reason="<one sentence the ` +
        `operator reads on the card>"), or have them ${params.onPage}.`
    : `No agent can ask for it while "${AGENTS_MAY_ASK_SWITCH_NAME}" is off: have them ${params.onPage}.`;
}

/** Why a cited instruction did not count, for the answer that says the operator was asked instead. */
export function instructionNotCountedNote(notTold: string | undefined): string | undefined {
  return notTold ? `The instruction did not count (${notTold}), so the operator was asked instead.` : undefined;
}
