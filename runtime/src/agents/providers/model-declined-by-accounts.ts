/**
 * Whether every account a chat may use by itself declines a provider's model: a router's synced account that does not
 * list it, a per-key router whose last good list lacks it, or an account that refused it within the refusal memo's
 * window. Only what an account offers is read. Limits and cooldowns are not refusals, and stay the walk's.
 */

import type { RoutableKind } from "../../canon/account-routability.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import {
  isModelNotFoundForAccount,
  isModelRefusedByAccount,
  isModelServedByAccount,
} from "../../canon/model-account-refusal.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { resolvePayerAffinityProfiles } from "../auth-profiles/payer-affinity.js";
import { billingPhraseOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential, virtualAccountServesModel } from "../auth-profiles/virtual-account-fields.js";
import { accountListsModel } from "./router-account-lists.js";

/** Whether one account declines a provider's model: it doesn't list it, or refused it within the memo's window. */
export function accountDeclinesModel(params: {
  store: AuthProfileStore;
  provider: string;
  modelId: string;
  profileId: string;
}): boolean {
  const { store, provider, modelId, profileId } = params;
  return (
    !virtualAccountServesModel(store.profiles[profileId], modelId) ||
    accountListsModel(profileId, modelId) === false ||
    isModelRefusedByAccount({ provider, modelId, profileId })
  );
}

export function everyAccountDeclinesModel(params: {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore | null;
  provider: string;
  modelId: string;
  /** The active pool; absent reads the Default pool, as the walk does. */
  poolId?: string;
  /** The use whose accounts are asked: an account can be on for one and off for another. Chat when absent. */
  kind?: RoutableKind;
}): boolean {
  const { cfg, store, provider, modelId, poolId, kind = "chat" } = params;
  if (!store?.profiles) {
    return false;
  }
  const declines = (profileId: string): boolean => accountDeclinesModel({ store, provider, modelId, profileId });
  // Most installs have no account that declines anything, and this runs on every route.
  if (!Object.keys(store.profiles).some(declines)) {
    return false;
  }
  // The walk's own order: never an account outside the pool, off in Arc, paused, or used only when it is picked.
  const accounts = resolveAuthProfileOrder({
    ...(cfg ? { cfg } : {}),
    store,
    provider,
    ...(poolId ? { poolId } : {}),
    routableFor: kind,
  });
  return accounts.length > 0 && accounts.every(declines);
}

/** How far each way of billing can add to a bill: nothing, a plan's paid extra, every use. */
const COST_ORDER: Readonly<Record<BillingPhrase, number>> = {
  included: 0,
  free: 0,
  in_your_plan: 0,
  plan_can_cost_extra: 1,
  pay_per_use: 2,
};

/**
 * Whether running a new default could move work onto an account that adds more to a bill: one offers the model that held
 * the default and declines the new one, and another, which can cost more, would serve the new one. Whichever other
 * accounts offer it, the first one's chats could end up there, now or at a limit. A new default never does that by
 * itself, so the model that held it stays. Work that runs on an account billed for every use already has nothing to
 * keep off a bill.
 *
 * Asked only about a model that took its place: a row that took the default or a name from another in this build, or
 * `held`, the model the caller is about to replace. For any other model it says no.
 */
export function newDefaultWouldBill(params: {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore | null;
  provider: string;
  modelId: string;
  /** The model the work runs on now, where the catalogue doesn't say. */
  held?: string;
  /** The account the work runs on now: one its entry names, or the one that refused the model. */
  onAccount?: string;
  /** The active pool; absent reads the Default pool, as the walk does. */
  poolId?: string;
  /** As in {@link everyAccountDeclinesModel}. */
  kind?: RoutableKind;
}): boolean {
  const { cfg, store, provider, modelId, poolId, onAccount, kind = "chat" } = params;
  if (!store?.profiles) {
    return false;
  }
  const wanted = modelId.trim().toLowerCase();
  const taken = curatedRowsForProvider(provider).find((row) => row.id.toLowerCase() === wanted)?.defaultFromTaken;
  const held = params.held ?? taken?.recommended ?? taken?.alias;
  if (!held) {
    return false;
  }
  const declines = (profileId: string, id: string) => accountDeclinesModel({ store, provider, modelId: id, profileId });
  if (!Object.keys(store.profiles).some((profileId) => declines(profileId, modelId))) {
    return false;
  }
  const costOf = (profileId: string, id: string) =>
    COST_ORDER[billingPhraseOfStoredProfile(store, profileId, id, provider)];
  const named = onAccount && store.profiles[onAccount] ? onAccount : undefined;
  if (named && costOf(named, held) === COST_ORDER.pay_per_use) {
    return false;
  }
  const inPool = resolveAuthProfileOrder({
    ...(cfg ? { cfg } : {}),
    store,
    provider,
    ...(poolId ? { poolId } : {}),
    routableFor: kind,
    // A router's switch says nothing of what a new default costs: its accounts serve again once it is on.
    keepSwitchedOffRouters: true,
  });
  // An entry that names an account runs on it wherever it stands, and on its router's others before the pool's.
  const beside = named
    ? resolvePayerAffinityProfiles({
        store,
        profileId: named,
        provider,
        includeSameConnectionSiblings: true,
        ...(poolId ? { poolId } : {}),
      })
    : [];
  const accounts = [...new Set([...beside, ...inPool])];
  return accounts.some(
    (left) =>
      declines(left, modelId) &&
      !declines(left, held) &&
      accounts.some((other) => !declines(other, modelId) && costOf(other, modelId) > costOf(left, held)),
  );
}

/**
 * {@link newDefaultWouldBill} for the account the chat itself is on, picked or placed: it can be one the pool only uses
 * when it is picked, or another than the one the default names. It counts while the chat may still use it.
 */
export function newDefaultWouldMoveChat(
  params: Omit<Parameters<typeof newDefaultWouldBill>[0], "held" | "onAccount" | "kind"> & { chatAccount: string },
): boolean {
  const { chatAccount, ...asked } = params;
  const { cfg, store, provider, modelId, poolId } = asked;
  if (
    !store?.profiles?.[chatAccount] ||
    !accountDeclinesModel({ store, provider, modelId, profileId: chatAccount }) ||
    !newDefaultWouldBill({ ...asked, onAccount: chatAccount })
  ) {
    return false;
  }
  return resolveAuthProfileOrder({
    ...(cfg ? { cfg } : {}),
    store,
    provider,
    ...(poolId ? { poolId } : {}),
    routableFor: "chat",
    named: [chatAccount],
  }).includes(chatAccount);
}

/**
 * Whether one account is known to offer a model, never by making a call. A refusal in the last day (the memo, or a
 * not-found with no success since) means no, and so does an account no longer stored, or a router list that lacks the
 * model (a synced account's `servedModels`, a per-key router's last list). Then `listsCount` decides what a list that
 * carries the model is worth: a router's list is not about the account (CLIProxyAPI reads its project's public file,
 * whatever the account's plan), so where a wrong yes fails a turn by itself (a harness's start,
 * `gateway/harness-pool/served-models.ts`) it is not enough, and only a call the account served since the process
 * started says yes; where a person acts on the answer (the offer to move a default) it is. Required, so a caller says
 * which it is.
 */
export function accountKnownToOfferModel(params: {
  store: AuthProfileStore | null | undefined;
  provider: string;
  modelId: string;
  profileId: string;
  listsCount: boolean;
}): boolean {
  const { store, provider, modelId, profileId, listsCount } = params;
  const ref = { provider, modelId, profileId };
  // A refusal outweighs any list: a router can list a model its upstream refuses.
  if (isModelRefusedByAccount(ref) || isModelNotFoundForAccount(ref)) {
    return false;
  }
  const credential = store?.profiles[profileId]; // secret-scan-ok: reads a stored account by id, no literal
  if (!credential) {
    // An account no longer stored (or a store that cannot be read) is known to offer nothing.
    return false;
  }
  const listed = isVirtualAccountCredential(credential)
    ? virtualAccountServesModel(credential, modelId)
    : accountListsModel(profileId, modelId);
  if (listed === false) {
    return false;
  }
  return (listsCount && listed === true) || isModelServedByAccount(ref);
}
