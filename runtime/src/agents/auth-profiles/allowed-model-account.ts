/**
 * Which account goes on when the operator allows a model for a kind: the one answer for the write that places it
 * (`placeAccountForAllowedModel`, account-place.ts) and for the card that says so before the operator approves
 * (`models` tool, `allow`).
 */

import { resolveAccountRoutability, type RoutableKind } from "../../canon/account-routability.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import type { AccountGoesOn } from "../../canon/permission-requests-account-goes-on.js";
import { billingPhraseOfCredentialForProvider, billingPhraseServingKind } from "../model-billing.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { accountUsableInArc } from "./account-use-refusal.js";
import { storedProfileBill } from "./may-bill.js";
import { accountOwnerBillingSetting } from "./owner-billing-read.js";
import {
  billingPhraseOfStoredProfile,
  everyUseWaits,
  isKeylessStoredProfile,
  modelBillsApart,
  modelWaitsForYes,
  planQuestionOpen,
  profileIdsOfProvider,
  readAccountPlace,
  servedKindsOfStoredProfile,
  startsPerUseModels,
  storedProfileCanBill,
} from "./routability.js";
import { ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { virtualAccountServesModel } from "./virtual-account-fields.js";

/** A model as a kind's list keys it, with how its row bills. */
export type AllowedModel = {
  provider: string;
  kind: RoutableKind;
  modelId?: string;
  rowPhrase: BillingPhrase;
};

/** The model of a kind's row, from its key (`provider/model`, or the provider alone). */
export function allowedModelOfRow(provider: string, kind: RoutableKind, rowKey: string): AllowedModel {
  const slash = rowKey.indexOf("/");
  const modelId = slash >= 0 ? rowKey.slice(slash + 1) : undefined;
  return {
    provider,
    kind,
    ...(modelId ? { modelId } : {}),
    rowPhrase: billingPhraseServingKind(provider, kind, modelId),
  };
}

export type AllowedModelAccount =
  /** Nothing to place: the accounts of `on` are on for the kind already, or, with none, the provider has none. */
  | { outcome: "nothing"; on: string[] }
  /** There are accounts, none on, and none bills as the row says. */
  | { outcome: "no_match" }
  /**
   * None that could go on now fits, and one waits for the operator's own answer: a yes to a model is not it.
   * `planQuestionOf`: the account that waits for whether it is on a plan, when that is the answer.
   */
  | { outcome: "waits"; planQuestionOf?: string }
  /** This account goes on, with a yes that covers uses billing as `yesPhrase`; `mayBill` is what a card says of them. */
  | { outcome: "place"; profileId: string; yesPhrase: BillingPhrase; mayBill: boolean };

export function accountForAllowedModel(
  store: AuthProfileStore,
  model: AllowedModel,
  now: number = Date.now(),
): AllowedModelAccount {
  const provider = normalizeProviderIdForAuth(model.provider);
  if (!provider || isFixtureProvider(provider)) {
    return { outcome: "nothing", on: [] };
  }
  const ids = profileIdsOfProvider(store, provider).filter(
    (id) =>
      accountUsableInArc(store, id) &&
      !isOperatorDisableActive(store.operatorDisabled?.[id], now) &&
      servedKindsOfStoredProfile(store, id).includes(model.kind) &&
      (!model.modelId || virtualAccountServesModel(store.profiles[id], model.modelId)),
  );
  // A local server's account is free but for the models it passes on to Ollama Cloud. Such a model has a yes of its own
  // (`modelBillsApart`); where the account can keep none, the account's yes is judged for the model.
  const billsOnFreeAccount = (id: string) =>
    isKeylessStoredProfile(store, id) &&
    !isKeylessStoredProfile(store, id, model.modelId) &&
    !modelBillsApart(store, id, model.modelId, model.provider);
  const on = ids.filter(
    (id) =>
      resolveAccountRoutability({
        kind: model.kind,
        place: readAccountPlace(
          store,
          id,
          model.kind,
          billsOnFreeAccount(id) ? model.modelId : undefined,
          model.provider,
        ),
      }).routable,
  );
  if (ids.length === 0 || on.length > 0) {
    return { outcome: "nothing", on };
  }
  const order = store.order?.[provider] ?? [];
  const inOrder = [...order.filter((id) => ids.includes(id)), ...ids.filter((id) => !order.includes(id))];
  // An account whose every use waits (a router moved to another address) is never switched on by a yes to one model.
  const ordered = inOrder.filter((id) => !everyUseWaits(store, id));
  const phraseOf = (id: string) =>
    billingPhraseOfCredentialForProvider({
      provider: model.provider,
      credential: store.profiles[id],
      ownerBilling: accountOwnerBillingSetting(store, id),
      modelId: model.modelId,
      keyless: isKeylessStoredProfile(store, id, model.modelId),
    });
  const profileId =
    ordered.find((id) => !phraseCanBill(phraseOf(id))) ?? ordered.find((id) => phraseOf(id) === model.rowPhrase);
  if (!profileId) {
    if (ordered.length === ids.length) {
      return { outcome: "no_match" };
    }
    const planQuestionOf = inOrder.find((id) => planQuestionOpen(store, id));
    return { outcome: "waits", ...(planQuestionOf ? { planQuestionOf } : {}) };
  }
  // The yes is for how the model's own provider bills: one given to a coding plan's model never covers the per-use
  // models on the same key, whichever of the two the key is stored under. A model that bills is recorded with the
  // account's billing, not its own: a setting on one model never widens the yes.
  const bills = storedProfileCanBill(store, profileId, model.modelId, model.provider);
  const yesPhrase = billingPhraseOfStoredProfile(
    store,
    profileId,
    bills && !billsOnFreeAccount(profileId) ? undefined : model.modelId,
    model.provider,
  );
  return {
    outcome: "place",
    profileId,
    yesPhrase,
    // The account's other models go on too, so a plan that may bill counts although this one model is set Free or Flat
    // rate, and so do its models set to Pay per use. That this model has a yes of its own (`modelBillsApart`) says
    // nothing of them.
    mayBill:
      phraseCanBill(yesPhrase) ||
      startsPerUseModels(store, profileId) ||
      (!modelBillsApart(store, profileId, model.modelId, model.provider) &&
        storedProfileBill(store, profileId, model.modelId, model.provider) !== "cannot_bill") ||
      storedProfileBill(store, profileId, undefined, model.provider) === "may_bill",
  };
}

/**
 * The accounts that allowing the model gives its own yes on: those on for the kind, else the one it would switch on, where
 * the model still waits. The one answer for the question a page or a card asks and for the write behind it.
 */
export function accountsModelYesCovers(
  store: AuthProfileStore,
  model: Omit<AllowedModel, "rowPhrase"> & { rowPhrase: () => BillingPhrase },
  now?: number,
): string[] {
  const waits = (id: string) => modelWaitsForYes(store, id, model.kind, model.modelId, model.provider);
  // Asked for every row of a list: most models never have a yes of their own, and are answered here.
  if (!model.modelId || !profileIdsOfProvider(store, normalizeProviderIdForAuth(model.provider)).some(waits)) {
    return [];
  }
  const answer = accountForAllowedModel(store, { ...model, rowPhrase: model.rowPhrase() }, now);
  const ids = answer.outcome === "nothing" ? answer.on : answer.outcome === "place" ? [answer.profileId] : [];
  return ids.filter(waits);
}

/**
 * Whether a row's model waits for a yes of its own, for what an agent that names it is told: undefined when it doesn't.
 * `accountOn`: an account it would run on is on for the kind, so only the model's yes is missing.
 */
export function modelOwnYesWait(
  provider: string,
  kind: RoutableKind,
  rowKey: string,
  agentDir?: string,
): { accountOn: boolean } | undefined {
  try {
    const model = allowedModelOfRow(provider, kind, rowKey);
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const ids = accountsModelYesCovers(store, { ...model, rowPhrase: () => model.rowPhrase });
    // An account with no stored place is on, as `resolveAccountRoutability` reads it.
    return ids.length > 0
      ? { accountOn: ids.some((id) => readAccountPlace(store, id, kind) !== "not_routable") }
      : undefined;
  } catch {
    // It only chooses the words: the refusal they are for stands.
    return undefined;
  }
}

/** What a card says of the account for this answer; undefined when no account goes on. */
function goesOnOf(answer: AllowedModelAccount): AccountGoesOn | undefined {
  return answer.outcome === "place" ? (answer.mayBill ? "can_bill" : "cannot_bill") : undefined;
}

/** What a card says of the account when this model is allowed; undefined when no account goes on. */
export function accountGoesOnWithModel(model: AllowedModel, agentDir?: string): AccountGoesOn | undefined {
  return goesOnOf(accountForAllowedModel(ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }), model));
}

/**
 * Whether switching this account on goes further than the card the operator read: it said nothing of an account, or
 * that nothing could bill and now something can. Doing less than the card said is fine.
 */
export function goesFurtherThanCard(answer: AllowedModelAccount, said: AccountGoesOn | undefined): boolean {
  const now = goesOnOf(answer);
  return now !== undefined && now !== said && said !== "can_bill";
}
