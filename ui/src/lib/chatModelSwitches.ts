/**
 * Which chat models Player One may use by itself, as Agent Models' Default tab
 * draws them (the routing experience, section 05, "Agent Models"): every chat
 * model grouped by its provider's accounts, each with its one switch.
 *
 * The rule is the runtime's (canon/model-routability.ts), asked in its order:
 * off, allowed, the account's place, blocked, nothing above. The page reads
 * the verdict's inputs from the runtime (`models.list`'s `decidedBy` and
 * availability, `onboard.status`'s account verdicts, `routing.get`'s switches)
 * and keeps the switches it has just written, so a switch answers at once
 * without waiting for the catalogue to be read again.
 */
import { billingCanCost, billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { isModelNotUsedInArc } from "@/lib/modelAvailability";
import { modelKey } from "@/lib/modelKey";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

/** The level that decided a row (the runtime's `DecidingLevel`). */
export type DecidingLevel = "off" | "allowed" | "account" | "blocked" | "nothing";

/** A model's own switch for chat: "always" allows it, "never" blocks it, null follows its account. */
export type ChatModelSwitch = "always" | "never" | null;

/**
 * A `models.list` row with what the routing experience added to it: how it bills and the level that decided it.
 * `billing` is the phrase as the wire carries it; read it through {@link chatModelBilling}, never raw, so a phrase
 * this build does not know draws no chip rather than a wrong one, and a pay-per-use model always asks before it is
 * switched on.
 */
export type ChatModelRow = ModelChoice & { billing?: unknown; decidedBy?: DecidingLevel; chatCapable?: boolean };

/** An `onboard.status` row with the account's verdict for chat. */
type AccountRow = ProviderMeta & { routable?: boolean; localPlace?: true };

/** How a chat model bills: the runtime's phrase off its `models.list` row, or none when it sent one this build does not know. */
export function chatModelBilling(model: { billing?: unknown } | undefined): BillingPhrase | undefined {
  return billingPhraseFromWire(model?.billing);
}

export interface ChatSwitches {
  allowed: ReadonlySet<string>;
  blocked: ReadonlySet<string>;
}

export function chatModelKey(model: { provider: string; id: string }): string {
  return modelKey(model.provider, model.id);
}

/**
 * Whether a provider's accounts are kept out of chat: every account row the
 * runtime reported says so. Without a row, a model's own account-level mark.
 */
export function providerKeptOut(
  provider: string,
  models: readonly ChatModelRow[],
  accounts: readonly ProviderMeta[] | undefined,
): boolean {
  const rows = (accounts ?? []).filter((row) => row.provider === provider) as AccountRow[];
  const judged = rows.filter((row) => typeof row.routable === "boolean");
  if (judged.length > 0) return judged.every((row) => row.routable === false);
  return models.some((m) => m.provider === provider && (m.notRoutable?.level === "account" || m.decidedBy === "account"));
}

/** A provider's stored accounts, by profile id: what its switch for chat writes. An account from the environment has none. */
export function providerProfileIds(provider: string, accounts: readonly ProviderMeta[] | undefined): string[] {
  return (accounts ?? []).filter((row) => row.provider === provider && row.source === "profile" && row.id).map((row) => row.id as string);
}

/** True when the provider's kept-out verdict came from a local switch click not yet reflected in `models.list`. */
export function providerLocallyKeptOut(provider: string, accounts: readonly ProviderMeta[] | undefined): boolean {
  const rows = (accounts ?? []).filter((row) => row.provider === provider) as AccountRow[];
  return rows.length > 0 && rows.every((row) => row.routable === false && row.localPlace === true);
}

/** The accounts as they stand once one provider's place for chat is written: each of its rows used automatically, or not. */
export function withProviderChat(
  accounts: readonly ProviderMeta[] | undefined,
  provider: string,
  on: boolean,
): ProviderMeta[] {
  return (accounts ?? []).map((row) => (row.provider === provider ? ({ ...row, routable: on, localPlace: true } as AccountRow) : row));
}

/** Switched off, not used in Arc, or ignored: it serves nothing, picked or not, so its switch cannot change it. */
export function chatModelOff(model: ChatModelRow, ignored?: ReadonlySet<string>): boolean {
  if (isModelNotUsedInArc(model)) return true;
  if (model.decidedBy === "off") return true;
  if (ignored?.has(chatModelKey(model))) return true;
  const availability = model.availability;
  return availability?.state === "unavailable" && availability.source === "operator";
}

/**
 * Whether an allowed model waits for the operator's OK (the runtime's canon `needsOk`; Frank, 2026-11-16: nothing
 * that can bill is used automatically until the operator said yes, for that use): it is allowed, but its account bills
 * and was never allowed for chat. The runtime's `models.list` mark is the answer; the page derives none. A switch the
 * page has just written to "always" also places the account (4.0.34), and the next `models.list` clears the mark.
 */
export function chatModelNeedsOk(
  model: ChatModelRow,
  context: { switches: ChatSwitches; ignored?: ReadonlySet<string> },
): boolean {
  return (
    model.notRoutable?.needsOk === true &&
    !chatModelOff(model, context.ignored) &&
    context.switches.allowed.has(chatModelKey(model))
  );
}

/**
 * Whether the model waits for a yes of its own: it bills on an account that otherwise adds nothing to a bill, and the
 * runtime holds it for that, though the account may be on for chat.
 */
export function chatModelWaits(model: ChatModelRow): boolean {
  return model.decidedBy === "account" && Boolean(model.allowAccounts?.length);
}

/** The rule, in its order, on what the page knows now. */
export function chatModelLevel(
  model: ChatModelRow,
  context: { keptOut: boolean; locallyKeptOut?: boolean; switches: ChatSwitches; ignored?: ReadonlySet<string> },
): DecidingLevel {
  const key = chatModelKey(model);
  if (chatModelOff(model, context.ignored)) return "off";
  // An allow lifts a kept-out account only when that account cannot bill: one that can waits for the operator's OK.
  if (chatModelNeedsOk(model, context)) return "account";
  if (context.switches.allowed.has(key)) return "allowed";
  if (context.switches.blocked.has(key)) return "blocked";
  if (chatModelWaits(model)) return "account";
  if (context.keptOut) {
    const billing = chatModelBilling(model);
    // A kept-out account can still let non-billable models through (`models.list` reports `decidedBy: "nothing"`).
    if (!context.locallyKeptOut && model.decidedBy === "nothing" && billing !== undefined && !billingCanCost(billing)) {
      return "nothing";
    }
    return "account";
  }
  return "nothing";
}

export function usedAutomatically(level: DecidingLevel): boolean {
  return level === "allowed" || level === "nothing";
}

/**
 * What turning a model on or off writes: the one switch. On an account used
 * automatically, off blocks it and on takes the block away; on a kept-out
 * account, on allows it and off blocks a non-billable or account-served model
 * (writing "never") or takes the allow away on a billable one. Undefined when
 * the model already is where it is asked to be.
 */
export function switchWrite(level: DecidingLevel, on: boolean, keptOut: boolean, billing?: BillingPhrase): ChatModelSwitch | undefined {
  if (level === "off" || usedAutomatically(level) === on) return undefined;
  if (on) return keptOut ? "always" : null;
  return !keptOut || level === "nothing" || (billing !== undefined && !billingCanCost(billing)) ? "never" : null;
}

/**
 * Whether a write asks first: one that lets Player One use a model by itself
 * (allowing it, or taking its block away) when its phrase can add to a bill.
 * A model whose phrase is missing or unknown to this build asks too, since the
 * answer that can bill is the one never to be wrong the other way. Switching
 * off never asks.
 */
export function switchAsks(
  write: ChatModelSwitch | undefined,
  billing: BillingPhrase | undefined,
  turnsOn: boolean = write === "always",
): boolean {
  return turnsOn && write !== undefined && write !== "never" && (billing === undefined || billingCanCost(billing));
}

/** The switches after one write, as the runtime will hold them. */
export function withSwitch(switches: ChatSwitches, key: string, write: ChatModelSwitch): ChatSwitches {
  const allowed = new Set(switches.allowed);
  const blocked = new Set(switches.blocked);
  allowed.delete(key);
  blocked.delete(key);
  if (write === "always") allowed.add(key);
  if (write === "never") blocked.add(key);
  return { allowed, blocked };
}

export interface ChatModelEntry {
  model: ChatModelRow;
  key: string;
  level: DecidingLevel;
  on: boolean;
  /** Allowed by the operator, but its account bills and was never allowed for chat (`chatModelNeedsOk`). */
  needsOk: boolean;
}

export interface ChatModelGroup {
  provider: string;
  keptOut: boolean;
  /** True when every account behind this provider has Use in Arc turned off. */
  notUsedInArc?: boolean;
  /** Shared billing phrase when every model in the group has the same phrase; undefined when mixed or absent. */
  billing?: BillingPhrase;
  /** True when models in the group have more than one distinct billing phrase (e.g. per-model overrides). */
  mixedBilling: boolean;
  /** True when at least one model in the group can add to a bill (or has an unknown billing phrase). */
  canBill: boolean;
  entries: ChatModelEntry[];
  onCount: number;
}

/**
 * Every chat model in groups by provider, with the models of `exclude` (the
 * default order's) left out so a model is on the page once. Groups used
 * automatically come first, in the catalogue's order; kept-out ones last.
 */
export function chatModelGroups(
  models: readonly ChatModelRow[],
  context: {
    accounts?: readonly ProviderMeta[];
    switches: ChatSwitches;
    exclude?: ReadonlySet<string>;
    ignored?: ReadonlySet<string>;
  },
): ChatModelGroup[] {
  const byProvider = new Map<string, ChatModelRow[]>();
  for (const model of models) {
    // The runtime says which rows are chat models; a specialist (image, decision) is not listed as one.
    if (model.chatCapable === false || context.exclude?.has(chatModelKey(model))) continue;
    const list = byProvider.get(model.provider) ?? [];
    list.push(model);
    byProvider.set(model.provider, list);
  }
  const groups: ChatModelGroup[] = [];
  for (const [provider, list] of byProvider) {
    const providerAccounts = (context.accounts ?? []).filter((row) => row.provider === provider);
    const notUsedInArc =
      (list.length > 0 && list.every((m) => isModelNotUsedInArc(m))) ||
      (providerAccounts.length > 0 && providerAccounts.every((row) => row.uses?.arc?.allowed === false));
    const keptOut = notUsedInArc || providerKeptOut(provider, models, context.accounts);
    const locallyKeptOut = !notUsedInArc && providerLocallyKeptOut(provider, context.accounts);
    const entries = list.map((model) => {
      const level = notUsedInArc
        ? "off"
        : chatModelLevel(model, { keptOut, locallyKeptOut, switches: context.switches, ignored: context.ignored });
      const needsOk = notUsedInArc ? false : chatModelNeedsOk(model, { switches: context.switches, ignored: context.ignored });
      return { model, key: chatModelKey(model), level, on: usedAutomatically(level), needsOk };
    });
    const phrases = new Set<BillingPhrase>();
    let canBill = false;
    for (const model of list) {
      const phrase = chatModelBilling(model);
      if (phrase !== undefined) phrases.add(phrase);
      if (phrase === undefined || billingCanCost(phrase)) canBill = true;
    }
    const mixedBilling = phrases.size > 1;
    const billing = phrases.size === 1 ? [...phrases][0] : undefined;
    groups.push({
      provider,
      keptOut,
      ...(notUsedInArc ? { notUsedInArc: true } : {}),
      billing,
      mixedBilling,
      canBill,
      entries,
      onCount: entries.filter((entry) => entry.on).length,
    });
  }
  return [...groups.filter((group) => !group.keptOut), ...groups.filter((group) => group.keptOut)];
}
