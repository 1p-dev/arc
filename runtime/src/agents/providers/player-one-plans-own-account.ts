/**
 * Player One AI plans (A-1201-11, plan section 6): connecting an own AI removes Player One AI.
 *
 * Frank, 1 Dec 17:13: "Own provider connected: Player One AI is removed". When a new account that can serve chat is
 * connected (an API key, a sign-in, a router, a custom endpoint, by the operator or an agent), every plan account and
 * its Vault item goes, the removal is recorded on the marker (`removedPlanIds`) so no later check adds the plans back,
 * and the platform is told through the plan source (`notify({type: "own-account-connected", planIds, at})`). An event
 * the source does not take is kept on the marker and sent with the next check (`player-one-plan-events.ts`). Nothing
 * asks first: the removal is automatic, and the card's "Use this plan" brings a plan back.
 *
 * What counts as an own account that can serve chat (`isOwnChatAccount`): any stored account the store's own reader
 * says serves chat (`servedKindsOfStoredProfile`, from `kindsServedByAccount`), which takes in a hand-pasted
 * `player-one-provider:default` key (the operator's own) and a router's or custom endpoint's own account, and leaves
 * out a machine sign-in (`google-antigravity`, which serves only its harness). Never a plan account, Player One Voice
 * (voice only) or an account derived from a router's list (the router's own account was the trigger, once).
 *
 * Called by the gateway after a connect that wrote a new account (`gateway/player-one-plans-own-account.ts`).
 */
import {
  isPlayerOnePlanAccount,
  PLAYER_ONE_PLAN_PROVIDER_ID,
  playerOnePlanIdOfProfile,
} from "../../canon/player-one-plans.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PlayerOnePlanEvent } from "../../plugin-sdk/player-one-plans.js";
import { servedKindsOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { queuePlanEvent, sendPendingPlanEvents } from "./player-one-plan-events.js";
import {
  heldPlayerOnePlanProfileIds,
  playerOnePlanDeps,
  type PlayerOnePlanCheckMarker,
  type PlayerOnePlanDeps,
  readPlayerOnePlanMarker,
  removePlanAccounts,
  withPlayerOnePlanLock,
  writePlayerOnePlanMarker,
} from "./player-one-plans.js";
import { isRouterDerivedProfile } from "./router-management-view.js";

const log = createSubsystemLogger("agents/player-one-plans");

export type OwnAccountPlanRemoval =
  | { status: "no-plans" }
  | { status: "not-own-chat-account" }
  | { status: "removed"; planIds: string[]; notified: boolean };

/** Whether `profileId` is an account of the operator's own that can serve chat (see the module comment). */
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

function sortedUnion(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())].toSorted();
}

/**
 * Remove every plan account because `profileId`, a newly connected account, is the operator's own AI. Does nothing,
 * cheaply, on an install with no plan account (every self-hosted install), and nothing for an account that is not an
 * own chat account. Throws only for a store or Vault fault; the gateway's caller logs it and the connect stands.
 */
export async function removePlayerOnePlansForOwnAccount(
  profileId: string,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<OwnAccountPlanRemoval> {
  const d = playerOnePlanDeps(overrides);
  const readStore = () => d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  if (heldPlayerOnePlanProfileIds(readStore().profiles).length === 0) {
    return { status: "no-plans" };
  }
  return await withPlayerOnePlanLock(async () => {
    // Read again inside the lock: a check that ran meanwhile may have changed the plan accounts.
    const store = readStore();
    const heldPlanIds = heldPlayerOnePlanProfileIds(store.profiles).flatMap((id) => playerOnePlanIdOfProfile(id) ?? []);
    if (heldPlanIds.length === 0) {
      return { status: "no-plans" };
    }
    if (!isOwnChatAccount(store, profileId)) {
      return { status: "not-own-chat-account" };
    }
    await removePlanAccounts(await d.getVaultService(), heldPlanIds, d);
    const previous = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID));
    // A plan the last check listed without a key goes too, so a later check that brings its key does not add it.
    const planIds = sortedUnion(
      heldPlanIds,
      (previous?.plans ?? []).map((plan) => plan.id),
    );
    const event: PlayerOnePlanEvent = { type: "own-account-connected", planIds, at: d.now() };
    const base: PlayerOnePlanCheckMarker = {
      ...(previous ?? { at: d.now(), outcome: "ok", trigger: "request" }),
      removedPlanIds: sortedUnion(previous?.removedPlanIds ?? [], planIds),
    };
    // Recorded with the event kept before the source is asked, so a crash or a hung source loses neither.
    const kept = queuePlanEvent(previous?.pendingEvents ?? [], event);
    writePlayerOnePlanMarker({ ...base, pendingEvents: kept }, d);
    d.emitCatalogChanged("player-one-plans.own-account");
    const left = await sendPendingPlanEvents(d.getSource(), kept, d.notifyTimeoutMs);
    if (left.length !== kept.length) {
      const { pendingEvents: _sent, ...rest } = base;
      writePlayerOnePlanMarker(left.length > 0 ? { ...rest, pendingEvents: left } : rest, d);
    }
    log.info(
      `evt=plan_removed_own_account profile=${profileId} plans=${planIds.length} notified=${left.length === 0} kept=${left.length}`,
    );
    return { status: "removed", planIds, notified: left.length === 0 };
  });
}
