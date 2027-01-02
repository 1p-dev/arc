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
import {
  isPlayerOneTrialAccount,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
  playerOnePlanIdOfProfile,
  playerOnePlanProviderForTier,
  playerOnePlanProviderOfProfile,
} from "../../canon/player-one-plans.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PlayerOnePlanEvent } from "../../plugin-sdk/player-one-plans.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderId } from "../provider-id.js";
import { hasDiscoveredModelList } from "./discovery-cache.js";
import { dropSentEvents, queuePlanEvent, sendPendingPlanEventsWithSent } from "./player-one-plan-events.js";
import { noteOwnAccountOutcome } from "./player-one-plan-news.js";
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
  | { status: "waiting-for-router-models"; providerId: string }
  | { status: "removed"; planIds: string[]; notified: boolean };

function sortedUnion(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())].toSorted();
}

function routerAccount(cred: AuthProfileCredential | undefined, routerId: string): boolean {
  if (!cred) {
    return false;
  }
  if (!isVirtualAccountCredential(cred)) {
    return normalizeProviderId(cred.provider) === routerId;
  }
  const parent = normalizeProviderId(cred.via.connectionProfileId.split(":")[0] || cred.via.adapter);
  return parent === routerId && cred.servedModels.length > 0 && (cred.display?.status ?? "active") === "active";
}

/** Complete a deferred trial removal once a remembered CLIProxyAPI router has discovered models and synced accounts. */
export async function removePlayerOnePlansForWaitingRouter(
  providerId: string,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<OwnAccountPlanRemoval> {
  return await removeOwnAccountPlans({ waitingRouter: normalizeProviderId(providerId) }, overrides);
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
  return await removeOwnAccountPlans({ profileId }, overrides);
}

async function removeOwnAccountPlans(
  target: { profileId: string } | { waitingRouter: string },
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<OwnAccountPlanRemoval> {
  const routerTarget = "waitingRouter" in target ? target.waitingRouter : undefined;
  const d = playerOnePlanDeps(overrides);
  if (
    routerTarget !== undefined &&
    !readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))?.waitingRouters?.includes(routerTarget)
  ) {
    return { status: "not-routable-own-chat-account" };
  }
  const readStore = () => d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  // Only the trial gives way to the operator's own AI (D-1201, 17:13); a paid plan's account stays theirs.
  const heldTrial = (profiles: Record<string, unknown>) =>
    heldPlayerOnePlanProfileIds(profiles).filter((id) => isPlayerOneTrialAccount(id));
  if (heldTrial(readStore().profiles).length === 0) {
    return { status: "no-plans" };
  }
  // Perform the local removal and marker write inside the shared lane; run network notify outside it so a slow or
  // hanging platform never blocks operator checks or "Use this plan".
  const local = await withPlayerOnePlanLock(async () => {
    // Read again inside the lock: a check that ran meanwhile may have changed the plan accounts.
    const store = readStore();
    const heldProfiles = heldTrial(store.profiles);
    const heldPlanIds = heldProfiles.flatMap((id) => playerOnePlanIdOfProfile(id) ?? []);
    if (heldPlanIds.length === 0) {
      return { status: "no-plans" as const };
    }
    const removedPlanProviders = [
      ...new Set(
        heldProfiles
          .map((id) => playerOnePlanProviderOfProfile(id))
          .filter((provider): provider is string => Boolean(provider)),
      ),
    ];
    const switchedOff = d.switchedOffProviders();
    const ownChatCtx = { switchedOffProviders: switchedOff, getProvider: d.getProvider, now: d.now() };
    const hasList = d.hasDiscoveredModelList ?? hasDiscoveredModelList;
    const previous = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
    let resolvedProfileId = "profileId" in target ? target.profileId : "";
    if (routerTarget !== undefined) {
      const row = d.getProvider(routerTarget);
      const listed = hasList(routerTarget) || (row !== undefined && hasList(row.id));
      const candidate =
        previous?.waitingRouters?.includes(routerTarget) && !switchedOff.has(routerTarget) && listed
          ? Object.keys(store.profiles).find(
              (id) =>
                routerAccount(store.profiles[id], routerTarget) && isRoutableOwnChatAccount(store, id, ownChatCtx),
            )
          : undefined;
      if (!candidate) {
        return { status: "not-routable-own-chat-account" as const };
      }
      resolvedProfileId = candidate;
    } else {
      if (!isRoutableOwnChatAccount(store, resolvedProfileId, ownChatCtx)) {
        return { status: "not-routable-own-chat-account" as const };
      }
      const cred = store.profiles[resolvedProfileId];
      const row =
        cred && !isVirtualAccountCredential(cred)
          ? (d.getProvider(cred.provider) ?? d.getProvider(normalizeProviderId(cred.provider)))
          : undefined;
      const isCliProxy = row && (row.id.toLowerCase() === "cliproxy" || row.type.toLowerCase() === "cliproxy");
      const routerId = row?.discovery && isCliProxy ? normalizeProviderId(row.id) : undefined;
      if (row && routerId && !hasList(row.id) && !hasList(routerId)) {
        writePlayerOnePlanMarker(
          {
            ...(previous ?? { at: d.now(), outcome: "ok", trigger: "request" }),
            waitingRouters: sortedUnion(previous?.waitingRouters ?? [], [routerId]),
          },
          d,
        );
        return { status: "waiting-for-router-models" as const, providerId: routerId };
      }
    }
    await removePlanAccounts(await d.getVaultService(), heldPlanIds, d);
    const remainingProfiles = readStore().profiles;
    const remainingProviders = new Set(
      Object.values(remainingProfiles)
        .map((cred) => (typeof cred?.provider === "string" ? normalizeProviderId(cred.provider) : ""))
        .filter(Boolean),
    );
    await d.cleanRemovedPlanProviderRouting(removedPlanProviders, (provider) => remainingProviders.has(provider));
    // A plan the last check listed without a key goes too, so a later check that brings its key does not add it.
    const planIds = sortedUnion(
      heldPlanIds,
      (previous?.plans ?? [])
        .filter((plan) => playerOnePlanProviderForTier(plan.tier) === PLAYER_ONE_TRIAL_PROVIDER_ID)
        .map((plan) => plan.id),
    );
    const event: PlayerOnePlanEvent = { type: "own-account-connected", planIds, at: d.now() };
    const {
      models: _m,
      waitingRouters: _w,
      ...previousWithoutModels
    } = previous ?? {
      at: d.now(),
      outcome: "ok",
      trigger: "request",
    };
    const base: PlayerOnePlanCheckMarker = {
      ...previousWithoutModels,
      removedPlanIds: sortedUnion(previous?.removedPlanIds ?? [], planIds),
    };
    // Recorded with the event kept before the source is asked, so a crash or a hung source loses neither.
    const kept = queuePlanEvent(previous?.pendingEvents ?? [], event);
    writePlayerOnePlanMarker({ ...base, pendingEvents: kept }, d);
    noteOwnAccountOutcome("trial-ended", d);
    d.emitCatalogChanged("player-one-plans.own-account");
    return { status: "removed" as const, profileId: resolvedProfileId, planIds, kept };
  });
  if (local.status !== "removed") {
    return local;
  }
  const { left, sent } = await sendPendingPlanEventsWithSent(d.getSource(), local.kept, d.notifyTimeoutMs);
  if (sent.length > 0) {
    // Re-read the live marker synchronously so concurrent updates during notify (e.g. removedPlanIds, plans, models)
    // are preserved while delivered pendingEvents are trimmed.
    const latest = readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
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
    `evt=plan_removed_own_account profile=${local.profileId} plans=${local.planIds.length} notified=${left.length === 0} kept=${left.length}`,
  );
  return { status: "removed", planIds: local.planIds, notified: left.length === 0 };
}
