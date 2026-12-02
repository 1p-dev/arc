/**
 * Player One AI plans (A-1201-11, plan section 6): an own AI usable for chat removes Player One AI.
 *
 * Frank, 1 Dec 17:13: "Own provider connected: Player One AI is removed"; the plan: "when a non-plan chat account
 * becomes routable". When an own chat account (`player-one-plans-own-chat.ts`) becomes routable for chat, as it is
 * connected or when a held chat use is switched on, every plan account and its Vault item goes, the removal is
 * recorded on the marker (`removedPlanIds`) so no later check adds the plans back, and the platform is told through
 * the plan source (`notify({type: "own-account-connected", planIds, at})`). An event the source does not take is kept
 * on the marker and sent with the next check (`player-one-plan-events.ts`). Nothing asks first: the removal is
 * automatic, and the card's "Use this plan" brings a plan back.
 *
 * Called by the gateway after a connect or a place change (`gateway/player-one-plans-own-account.ts`).
 */
import { PLAYER_ONE_PLAN_PROVIDER_ID, playerOnePlanIdOfProfile } from "../../canon/player-one-plans.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PlayerOnePlanEvent } from "../../plugin-sdk/player-one-plans.js";
import { queuePlanEvent, sendPendingPlanEvents } from "./player-one-plan-events.js";
import { isRoutableOwnChatAccount } from "./player-one-plans-own-chat.js";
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

const log = createSubsystemLogger("agents/player-one-plans");

export type OwnAccountPlanRemoval =
  | { status: "no-plans" }
  | { status: "not-routable-own-chat-account" }
  | { status: "removed"; planIds: string[]; notified: boolean };

function sortedUnion(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())].toSorted();
}

function samePlanEvent(a: PlayerOnePlanEvent, b: PlayerOnePlanEvent): boolean {
  return (
    a.type === b.type &&
    a.at === b.at &&
    a.planIds.length === b.planIds.length &&
    a.planIds.every((id, index) => id === b.planIds[index])
  );
}

/** Drop delivered events from the live pending list without touching newer events queued during the network call. */
function dropSentEvents(
  livePending: readonly PlayerOnePlanEvent[],
  sent: readonly PlayerOnePlanEvent[],
): PlayerOnePlanEvent[] {
  const toDrop = [...sent];
  const remaining: PlayerOnePlanEvent[] = [];
  for (const event of livePending) {
    const match = toDrop.findIndex((delivered) => samePlanEvent(event, delivered));
    if (match >= 0) {
      toDrop.splice(match, 1);
      continue;
    }
    remaining.push(event);
  }
  return remaining;
}

/**
 * Remove every plan account because `profileId` is the operator's own AI and now routable for chat. Does nothing,
 * cheaply, on an install with no plan account (every self-hosted install), and nothing for an account that is not an
 * own chat account routable for chat. Throws only for a store or Vault fault; the gateway's caller logs it and the connect stands.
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
  // Perform the local removal and marker write inside the shared lane; run network notify outside it so a slow or
  // hanging platform never blocks operator checks or "Use this plan".
  const local = await withPlayerOnePlanLock(async () => {
    // Read again inside the lock: a check that ran meanwhile may have changed the plan accounts.
    const store = readStore();
    const heldPlanIds = heldPlayerOnePlanProfileIds(store.profiles).flatMap((id) => playerOnePlanIdOfProfile(id) ?? []);
    if (heldPlanIds.length === 0) {
      return { status: "no-plans" as const };
    }
    if (
      !isRoutableOwnChatAccount(store, profileId, {
        switchedOffProviders: d.switchedOffProviders(),
        getProvider: d.getProvider,
        now: d.now(),
      })
    ) {
      return { status: "not-routable-own-chat-account" as const };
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
    return { status: "removed" as const, planIds, kept };
  });
  if (local.status !== "removed") {
    return local;
  }
  const left = await sendPendingPlanEvents(d.getSource(), local.kept, d.notifyTimeoutMs);
  if (left.length !== local.kept.length) {
    // Re-read the live marker synchronously so concurrent updates during notify (e.g. removedPlanIds, plans, models)
    // are preserved while delivered pendingEvents are trimmed.
    const sent = local.kept.slice(0, local.kept.length - left.length);
    const latest = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_PROVIDER_ID));
    if (latest) {
      const livePending = latest.pendingEvents ?? [];
      const remaining = dropSentEvents(livePending, sent);
      if (remaining.length !== livePending.length) {
        const { pendingEvents: _sent, ...rest } = latest;
        writePlayerOnePlanMarker(remaining.length > 0 ? { ...rest, pendingEvents: remaining } : rest, d);
      }
    }
  }
  log.info(
    `evt=plan_removed_own_account profile=${profileId} plans=${local.planIds.length} notified=${left.length === 0} kept=${left.length}`,
  );
  return { status: "removed", planIds: local.planIds, notified: left.length === 0 };
}
