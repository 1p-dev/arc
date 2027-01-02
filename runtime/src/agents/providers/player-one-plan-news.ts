/**
 * What the chat with the "Add AI account" button still has to hear: an own AI account was connected, and whether the
 * free trial ended with it. Kept on the plan marker, beside the trial it is about, and written on the plan lane, so it
 * says what Arc did and never what the page claims, and it survives a reload and a restart.
 *
 * One chat, one message, for good: opening the window from a chat names that chat, the connect adds what came of it,
 * and telling the chat closes the note. Without a trial there is never a note.
 */
import { PLAYER_ONE_PLAN_MARKER_PROVIDER_ID } from "../../canon/player-one-plans.js";
import { normalizeProviderId } from "../provider-id.js";
import { hasStoredPlayerOneTrial, isOwnChatAccount } from "./player-one-plans-own-chat.js";
import {
  playerOnePlanDeps,
  type PlayerOnePlanDeps,
  readPlayerOnePlanMarker,
  type TrialOutcome,
  withPlayerOnePlanLock,
  writePlayerOnePlanMarker,
} from "./player-one-plans.js";

const readMarker = (d: PlayerOnePlanDeps) => readPlayerOnePlanMarker(d.getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));

/** Whether the free trial is the operator's only AI for chat; false when the accounts cannot be read. */
export function isOnFreeTrialOnly(overrides?: Partial<PlayerOnePlanDeps>): boolean {
  try {
    const store = playerOnePlanDeps(overrides).loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    return hasStoredPlayerOneTrial(store) && !Object.keys(store.profiles).some((id) => isOwnChatAccount(store, id));
  } catch {
    return false;
  }
}

/** The Add account window was opened from `sessionKey`: that chat hears of the account connected next. */
export async function expectOwnAccount(sessionKey: string, overrides?: Partial<PlayerOnePlanDeps>): Promise<void> {
  await withPlayerOnePlanLock(async () => {
    const d = playerOnePlanDeps(overrides);
    const marker = readMarker(d);
    if (!marker || marker.ownAccountNews?.outcome || marker.ownAccountNews?.told || !isOnFreeTrialOnly(overrides)) {
      return;
    }
    writePlayerOnePlanMarker({ ...marker, ownAccountNews: { sessionKey } }, d);
  });
}

/**
 * `profileId` was connected and the free trial is still there: Arc doesn't use the account for chat by itself. A router
 * that has no model yet is nothing to tell of: its first model ends the trial, and that is noted then.
 */
export async function noteTrialGoesOn(profileId: string, overrides?: Partial<PlayerOnePlanDeps>): Promise<void> {
  await withPlayerOnePlanLock(async () => {
    const d = playerOnePlanDeps(overrides);
    const store = d.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    if (!hasStoredPlayerOneTrial(store)) {
      return;
    }
    const provider = normalizeProviderId(store.profiles[profileId]?.provider ?? "");
    const waiting = readMarker(d)?.waitingRouters?.includes(provider) === true;
    noteOwnAccountOutcome(waiting ? undefined : "trial-goes-on", d);
  });
}

/** Keep what an own account's connect did to the trial, if anything yet. The caller holds the plan lane. */
export function noteOwnAccountOutcome(outcome: TrialOutcome | undefined, d: PlayerOnePlanDeps): void {
  const marker = readMarker(d);
  if (!marker?.ownAccountNews || marker.ownAccountNews.told) {
    return;
  }
  writePlayerOnePlanMarker({ ...marker, ownAccountNews: { ...marker.ownAccountNews, outcome } }, d);
}

/**
 * Tell `sessionKey` what came of the account connected from it, once. `tell` answers whether the message was taken; one
 * that wasn't leaves the note for later.
 */
export async function tellOwnAccountNews(
  sessionKey: string,
  tell: (outcome: TrialOutcome) => Promise<boolean>,
  overrides?: Partial<PlayerOnePlanDeps>,
): Promise<void> {
  await withPlayerOnePlanLock(async () => {
    const d = playerOnePlanDeps(overrides);
    const news = readMarker(d)?.ownAccountNews;
    if (!news?.outcome || news.told || news.sessionKey !== sessionKey) {
      return;
    }
    const taken = await tell(news.outcome);
    const marker = readMarker(d);
    if (taken && marker) {
      writePlayerOnePlanMarker({ ...marker, ownAccountNews: { ...news, told: true } }, d);
    }
  });
}
