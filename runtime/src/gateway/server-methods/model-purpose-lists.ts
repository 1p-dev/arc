import type { CoveredAccount } from "../../agents/auth-profiles/covered-accounts.js";
import { canonicalModelKey } from "../../agents/model-key.js";
import type { KindOrder, KindRowState, ListedKind } from "../../agents/routing/kind-resolver.js";
import type { AccountKind } from "../../canon/account-kind.js";
import { type BillingPhrase, billingPhraseOfRow } from "../../canon/billing-phrase.js";
import type { DecidingLevel, ModelSwitch } from "../../canon/model-routability.js";
import { type VoiceCallProviders, type VoiceUse, voiceListRowUses } from "../../voice/voice-list-uses.js";
import type { PurposeProvider, PurposeUnusableReason } from "./model-purposes.js";

/**
 * A kind's two lists as `models.purposes` answers them (routable model lists
 * plan, phase 4): what the Decision Models and Web Search pages draw, built
 * from the kind resolver's order, so a page shows what a call would do. A row
 * the page cannot name (a provider the purpose's list does not carry, such as
 * a catalogue provider with no decision adapter here) is left out.
 */

export type PurposeListRow = {
  /** The row's key in the lists: `provider/model`, or a search provider's id. */
  key: string;
  /** The catalogue provider the row runs on (a search provider that runs no model: its own id). */
  provider: string;
  /** The model id, for a model kind. */
  id?: string;
  /** The id the setting uses for the provider, when it differs (web search calls xAI `grok`). */
  settingId?: string;
  /** The row's name: the model's, or the search provider's. */
  name: string;
  /** A display name for a provider the catalogue has no file for. */
  label?: string;
  accountKind?: AccountKind;
  /** How the row bills, in one of the five phrases (canon `billing-phrase.ts`). A row of no account kind is a free provider. */
  billing: BillingPhrase;
  /** The level that decided the row, in the canon's order: off, allowed, the account, blocked, or nothing above. */
  decidedBy: DecidingLevel;
  /** The row's own switch for the kind, absent when it has none: what a page's Undo puts back, never read from `decidedBy`. */
  switch?: ModelSwitch;
  /** A row turned off: the switch it had before, which Turn back on puts back. Absent: none, it follows its account. */
  offFrom?: Exclude<ModelSwitch, "off">;
  /** The provider can serve it now, and its model is neither ignored nor turned off for the kind. A row that cannot is still in its list, marked. */
  usable: boolean;
  /** Why not, when its provider cannot serve. */
  reason?: PurposeUnusableReason;
  /** The operator ignored the model: off, whichever list it is in. */
  ignored?: true;
  /** The operator placed this row, or it is where the catalogue's order put it. */
  placed: boolean;
  /** A voice list's row (Speech, Transcription, Live calls): what it can be used for (`voice/voice-list-uses.ts`). */
  uses?: VoiceUse[];
  /**
   * The operator allowed the row, but its account bills and was never allowed for the kind, so nothing uses it by
   * itself: the page shows "Needs your OK" and its Allow asks about `needsOkAccount` (canon `needsOk`).
   */
  needsOk?: true;
  /** The account (an account id) the row's Allow asks to use for the kind. */
  needsOkAccount?: string;
  /** A model that bills and waits for its own yes: the accounts allowing it covers, for the page to ask about. */
  allowAccounts?: CoveredAccount[];
  /** Kept out by an account that can bill, allowed or not: an agent naming it waits for the account's yes (kind-resolver.ts). */
  accountBills?: true;
  /** For such a row: the account that yes is for. */
  billingAccount?: string;
  /** Search chats by meaning is on and built on this model: turning the row off for the kind pauses it. */
  meaningIndex?: true;
};

export type PurposeLists = {
  routable: PurposeListRow[];
  notRoutable: PurposeListRow[];
  /** The rows the operator turned off for the kind: in neither list, serving nothing here, each with Turn back on. */
  off: PurposeListRow[];
  /** The operator placed at least one row. False is the default order, and nothing to reset. */
  customised: boolean;
};

/** The lists with the row of the model Search chats by meaning is built on marked; `keys` are that row's (none: no mark). */
export function markMeaningIndex(lists: PurposeLists, keys: readonly string[]): PurposeLists {
  if (keys.length === 0) {
    return lists;
  }
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  const mark = (rows: PurposeListRow[]) =>
    rows.map((row) =>
      wanted.has(canonicalModelKey(row.key).toLowerCase()) ? { ...row, meaningIndex: true as const } : row,
    );
  return { ...lists, routable: mark(lists.routable), notRoutable: mark(lists.notRoutable), off: mark(lists.off) };
}

export type PurposeListRowBilling = {
  accountKind?: (provider: string, modelId?: string) => AccountKind | undefined;
  chargedApart?: (provider: string, modelId?: string) => boolean;
  ownerBilling?: (provider: string, modelId?: string) => BillingPhrase | undefined;
  allowAccounts?: (provider: string, modelId: string) => CoveredAccount[];
};

function rowOf(
  kind: ListedKind,
  state: KindRowState,
  providers: readonly PurposeProvider[],
  voice: VoiceCallProviders | undefined,
  rowBilling?: PurposeListRowBilling,
): PurposeListRow | undefined {
  const { row } = state;
  // Web search, spoken replies and live voice list providers, not models: the row's key is the provider's id.
  const byProvider = kind === "web-search" || kind === "spoken-replies" || kind === "live-voice";
  const entry = byProvider
    ? providers.find((candidate) => (candidate.settingId ?? candidate.provider) === row.key)
    : providers.find((candidate) => candidate.provider === row.provider);
  if (!entry) {
    return undefined;
  }
  // Every other kind lists models: `provider/model`.
  const id = byProvider ? undefined : row.key.slice(row.key.indexOf("/") + 1);
  const modelName = id !== undefined ? entry.rows.find((candidate) => candidate.id === id)?.name : entry.rows[0]?.name;
  const blocked = state.kept?.drop === "provider_unavailable";
  const streams = id !== undefined ? entry.rows.find((candidate) => candidate.id === id)?.realtime : undefined;
  const uses = voice ? voiceListRowUses(kind, { provider: entry.provider, streams }, voice) : undefined;
  const accountKind =
    id !== undefined && rowBilling?.accountKind ? rowBilling.accountKind(entry.provider, id) : entry.accountKind;
  const chargedApart =
    id !== undefined && rowBilling?.chargedApart
      ? rowBilling.chargedApart(entry.provider, id)
      : entry.chargedApart === true;
  const resolvedBilling = rowBilling?.ownerBilling?.(entry.provider, id);
  const allowAccounts = id !== undefined ? (rowBilling?.allowAccounts?.(entry.provider, id) ?? []) : [];
  return {
    key: row.key,
    provider: entry.provider,
    ...(id !== undefined ? { id } : {}),
    ...(entry.settingId ? { settingId: entry.settingId } : {}),
    name: entry.label ?? modelName ?? id ?? row.key,
    ...(entry.label ? { label: entry.label } : {}),
    ...(accountKind ? { accountKind } : {}),
    billing:
      resolvedBilling ??
      billingPhraseOfRow({
        accountKind,
        keyless: accountKind === undefined && !chargedApart,
        chargedApart,
      }),
    decidedBy: state.decidedBy,
    ...(state.switch ? { switch: state.switch } : {}),
    ...(state.offFrom ? { offFrom: state.offFrom } : {}),
    usable:
      state.kept?.drop !== "provider_unavailable" &&
      state.kept?.drop !== "model_ignored" &&
      state.kept?.drop !== "model_off",
    ...(blocked && entry.reason ? { reason: entry.reason } : {}),
    ...(state.kept?.drop === "model_ignored" ? { ignored: true as const } : {}),
    placed: state.placed,
    ...(uses ? { uses } : {}),
    ...(state.needsOk ? { needsOk: true as const } : {}),
    ...(state.needsOkAccount ? { needsOkAccount: state.needsOkAccount } : {}),
    ...(allowAccounts.length > 0 ? { allowAccounts } : {}),
    ...(state.accountBills ? { accountBills: true as const } : {}),
    ...(state.billingAccount ? { billingAccount: state.billingAccount } : {}),
  };
}

/** `voice`: a voice list's call providers, so each row says what it is used for (`uses`). */
export function purposeLists(
  kind: ListedKind,
  order: KindOrder,
  providers: readonly PurposeProvider[],
  voice?: VoiceCallProviders,
  rowBilling?: PurposeListRowBilling,
): PurposeLists {
  const rows = (states: KindRowState[]) =>
    states.flatMap((state) => {
      const row = rowOf(kind, state, providers, voice, rowBilling);
      return row ? [row] : [];
    });
  return {
    routable: rows(order.routable),
    notRoutable: rows(order.notRoutable),
    off: rows(order.off),
    customised: order.customised,
  };
}
