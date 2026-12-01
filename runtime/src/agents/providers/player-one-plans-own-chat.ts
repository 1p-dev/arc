/**
 * Player One AI plans (A-1201-11, plan section 6): which accounts are the operator's own AI for chat, and whether one
 * is routable for it. The one answer both rules read:
 * - an own account that becomes routable for chat removes the plan accounts (`player-one-plans-own-account.ts`);
 * - while one is routable for chat, a plan check adds no plan account (`player-one-plans.ts`); it still lists the
 *   plans, and "Use this plan" is the way back.
 *
 * An own chat account is any stored account the store's own reader says serves chat (`servedKindsOfStoredProfile`,
 * from `kindsServedByAccount`): an API key, a sign-in, a router's or custom endpoint's own account, and a hand-pasted
 * `player-one-provider:default` key (the operator's own). Never a plan account, Player One Voice (voice only), an
 * account derived from a router's list (the router's own account counts, once) or a machine sign-in
 * (`google-antigravity`, which serves only its harness and so no kind).
 *
 * Routable for chat is the account's place for chat (`profileRoutabilityOfKind`, canon `account-routability.ts`): Arc
 * uses it by itself. A pay-per-use key whose chat use is held until the last step of adding is not, so it removes
 * nothing until that use is switched on.
 *
 * A leaf: it reads the store already in hand and imports nothing of the plan check.
 */
import { isPlayerOnePlanAccount } from "../../canon/player-one-plans.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { profileRoutabilityOfKind, servedKindsOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isRouterDerivedProfile } from "./router-management-view.js";

/** Whether `profileId` is an account of the operator's own that can serve chat. */
export function isOwnChatAccount(store: AuthProfileStore, profileId: string): boolean {
  const credential = store.profiles[profileId]; // secret-scan-ok: a stored shape, read for its provider and type
  if (!credential || isPlayerOnePlanAccount(profileId) || isVoiceOnlyProvider(credential.provider)) {
    return false;
  }
  if (isRouterDerivedProfile(store.profiles, profileId)) {
    return false;
  }
  return servedKindsOfStoredProfile(store, profileId).includes("chat");
}

/** Whether `profileId` is an own chat account that Arc uses for chat by itself. */
export function isRoutableOwnChatAccount(store: AuthProfileStore, profileId: string): boolean {
  return (
    isOwnChatAccount(store, profileId) &&
    profileRoutabilityOfKind({ store, profileId, kind: "chat" })?.routable === true
  );
}

/** Whether any account in the store is an own chat account routable for chat. */
export function hasRoutableOwnChatAccount(store: AuthProfileStore): boolean {
  return Object.keys(store.profiles).some((profileId) => isRoutableOwnChatAccount(store, profileId));
}
