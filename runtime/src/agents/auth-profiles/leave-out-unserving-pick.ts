import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveSessionAccount } from "../../sessions/session-account.js";
import { isPoolListFenced, UNREADABLE_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import { isCredentialExtensionNotConfirmedInstalled } from "./extension-ready.js";
import { resolveAuthProfileOrder } from "./order.js";
import { settleSessionAccountForTurn } from "./place-moving-session.js";
import { sessionAccountSource } from "./place-session-account.js";
import { isOverrideInActivePool } from "./session-override.js";
import type { AuthProfileStore } from "./types.js";

type PickTurn = {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId: string;
  poolId?: string;
  poolStoreUnreadable?: boolean;
};

/**
 * Whether the picked account is one of the pool's that the chat may use, and only doesn't serve this model. An account
 * that can't be used for another reason is left to `resolveSessionAuthProfileOverride`.
 */
export function pickOnlyLacksModel(
  picked: string,
  params: PickTurn,
  named: { named?: string[] } = { named: [picked] },
): boolean {
  const { cfg, store, provider, modelId, poolId } = params;
  if (!store.profiles[picked]) {
    return false;
  }
  if (params.poolStoreUnreadable || poolId === UNREADABLE_ACCOUNT_POOL_ID || !isPoolListFenced(poolId)) {
    return false;
  }
  if (isCredentialExtensionNotConfirmedInstalled(store.profiles[picked]) && isOverrideInActivePool(picked, poolId)) {
    return false;
  }
  const from = { cfg, store, provider, ...(poolId ? { poolId } : {}) };
  return (
    resolveAuthProfileOrder({ ...from, routableFor: "chat", named: [picked] }).includes(picked) &&
    !resolveAuthProfileOrder({ ...from, ...named, routableFor: "chat", modelId }).includes(picked)
  );
}

/** Takes the pick off a copy of the row and puts the account that last answered the chat there, as one Arc placed. */
function standOnLastAnswering(entry: SessionEntry, picked: string, provider: string): void {
  delete entry.authProfileOverride;
  delete entry.authProfileOverrideSource;
  delete entry.authProfileOverrideCompactionCount;
  const last = resolveSessionAccount(entry, provider);
  if (last?.source === "last-turn" && last.profileId !== picked) {
    entry.authProfileOverride = last.profileId;
    entry.authProfileOverrideSource = "auto";
    entry.authProfileOverrideCompactionCount = entry.compactionCount ?? 0;
  }
}

/**
 * Takes a picked account that doesn't serve the model off `entry`, a copy of the chat's row that is never saved. A
 * message does the same (`createModelSelectionState`, `placeForUnservingPick`); `resolveSessionAuthProfileOverride`
 * keeps a picked account whatever the model. The account that last answered the chat is asked first.
 */
export function leaveOutUnservingPick(entry: SessionEntry, params: PickTurn): void {
  const picked = entry.authProfileOverride?.trim();
  if (!picked || sessionAccountSource(entry) !== "user") {
    return;
  }
  const named = entry.authProfileOverrideSource === "user" ? { named: [picked] } : {};
  if (pickOnlyLacksModel(picked, params, named)) {
    standOnLastAnswering(entry, picked, params.provider);
  }
}

/**
 * The account a turn runs on when the one picked with the chat's model doesn't serve that model: placed by the pool's
 * own mode, as in a chat with no pick, and kept while it can serve. Undefined when the pick serves, or when none of
 * `allowed` can take its place.
 *
 * A pick beside the model stays on the row, so the account is returned for this turn alone (`onRow: false`). One
 * written in the model (`model@account`) leaves the row's own account free, and the placed one is written there.
 */
export function placeForUnservingPick(
  entry: SessionEntry,
  params: PickTurn & {
    picked: string;
    /** The accounts the turn may ask (`resolvePinnedTurnAllowedProfiles`). */
    allowed: readonly string[] | undefined;
    coldMove?: { cacheColdAt: number | undefined };
  },
): { profileId: string; onRow: boolean; written: boolean } | undefined {
  const { cfg, store, provider, modelId, poolId, picked, allowed, coldMove } = params;
  if (!pickOnlyLacksModel(picked, params)) {
    return undefined;
  }
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    modelId,
    ...(poolId ? { poolId } : {}),
    ...(allowed ? { allowedProfiles: allowed } : {}),
    routableFor: "chat",
  });
  if (order.length === 0) {
    return undefined;
  }
  const onRow = sessionAccountSource(entry) !== "user";
  const placed = onRow ? entry : { ...entry };
  if (!onRow) {
    standOnLastAnswering(placed, picked, provider);
  }
  const written = settleSessionAccountForTurn({
    entry: placed,
    cfg,
    store,
    provider,
    modelId,
    ...(poolId ? { poolId } : {}),
    ...(coldMove ? { coldMove } : {}),
  });
  const profileId = placed.authProfileOverride?.trim();
  return profileId && order.includes(profileId)
    ? { profileId, onRow, written: onRow && written !== undefined }
    : undefined;
}
