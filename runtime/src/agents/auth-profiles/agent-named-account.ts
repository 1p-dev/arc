/**
 * An account the operator uses "only when picked" is used when a person picks it. An agent that names it, beside a
 * model or in a routing profile, is not a person picking it. This is the one place that says so: the writes an agent
 * makes ask `agentNamedAccountRefusal`, and a chat's turn asks `agentNamedAccountOfRow` whether its account was an
 * agent's choice. Whether the account is kept for a pick is the one decider's answer (`onlyWhenPickedRefusal`): it is
 * while another account of its provider is on for chat.
 */

import type { SessionEntry } from "../../config/sessions/types.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { onlyWhenPickedRefusal } from "./routability.js";
import { ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** Whether only a person's pick may use the account for chat, one that bills included. */
export function accountNeedsPersonsPick(store: AuthProfileStore, profileId: string): boolean {
  const provider = store.profiles[profileId]?.provider;
  return (
    provider !== undefined &&
    onlyWhenPickedRefusal({ store, provider, kind: "chat", keptOut: [profileId] }) !== undefined
  );
}

/** Why an agent may not name this account, or undefined when it may. Accounts that cannot be read refuse. */
export function agentNamedAccountRefusal(
  profileId: string | undefined,
  readStore: () => AuthProfileStore = () => ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }),
): string | undefined {
  const account = profileId?.trim();
  if (!account) {
    return undefined;
  }
  try {
    return accountNeedsPersonsPick(readStore(), account)
      ? `Account "${account}" is used only when a person picks it, and an agent naming it is not that. Name the model without the account, or ask the operator to pick the account or switch Chat on for it in its Used for panel (Admin, Accounts & Pools).`
      : undefined;
  } catch {
    return `Account "${account}" cannot be checked now, so an agent may not name it. Try again in a moment.`;
  }
}

/**
 * The account a chat's row holds that no person named. The model and the account are written together, with who chose
 * them (`sessions/model-overrides.ts`), so an account named on purpose beside a model an agent chose is the agent's, and
 * so is one written in the model itself (`model@account`) by an agent, by Auto or by a move Arc made to the default.
 * Undefined for one a person named, and for one the runtime placed.
 */
export function agentNamedAccountOfRow(entry: AccountRow | undefined): string | undefined {
  return entry ? (accountBesideAgentsModel(entry) ?? accountInMovedModel(entry)) : undefined;
}

type AccountRow = Pick<
  SessionEntry,
  | "authProfileOverride"
  | "authProfileOverrideSource"
  | "modelAccountByArc"
  | "modelInitiatedBy"
  | "modelOverride"
  | "providerOverride"
  | "repinNotice"
>;

/** The account beside a model an agent chose. Auto writes none there, so one beside Auto's model is a person's. */
export function accountBesideAgentsModel(entry: AccountRow): string | undefined {
  return entry.modelInitiatedBy === "agent" && entry.authProfileOverrideSource === "user"
    ? entry.authProfileOverride?.trim() || undefined
    : undefined;
}

/** The account written in a model an agent or Auto chose, or that Arc moved the chat to. */
export function accountInMovedModel(entry: AccountRow): string | undefined {
  const { model, profile } = splitTrailingAuthProfile(entry.modelOverride ?? "");
  return entry.modelInitiatedBy || entry.modelAccountByArc || movedToDefault(entry, model) ? profile : undefined;
}

/** The chat's notice says Arc moved it to this very model: a row with no `modelAccountByArc` on it is read by that. */
function movedToDefault(entry: AccountRow, model: string): boolean {
  const notice = entry.repinNotice;
  if (!notice || notice.accountOnly || notice.keepsChoice) {
    return false;
  }
  const provider = entry.providerOverride?.trim();
  return notice.newModel.trim().toLowerCase() === (provider ? `${provider}/${model}` : model).toLowerCase();
}
