import type { AvailabilityContext } from "../../canon/availability-verdict.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  isPendingRouterDropIfSingleStore,
  isProfileIdForProvider,
  namedUserAccountPinOf,
  type SessionPinAccountLike,
} from "../routing/removed-account-refusal.js";
import { accountUsableInArc } from "./account-use-refusal.js";
import { pinnedAccountExtensionNotConfirmedInstalled } from "./extension-ready.js";
import { isOverrideInActivePool, namedAccountOff } from "./named-account-off.js";
import { resolveAuthProfileOrder } from "./order.js";
import {
  isSameModelOn,
  parsePinnedModelOverride,
  resolvePinnedTurnAllowedProfiles,
  resolveStoredSessionPinProfileId,
} from "./payer-affinity.js";
import { listProfilesForProvider } from "./provider-profiles.js";
import type { AuthProfileStore } from "./types.js";
import { virtualAccountServesModel } from "./virtual-account-fields.js";

type PickedAccountTurn = {
  cfg?: PlayerOneConfig;
  /** The model the turn runs: an account that doesn't serve it is no other account to ask. */
  modelId: string | undefined;
  turnContext?: AvailabilityContext;
};

/**
 * The accounts a turn on the picked model may ask, where the pick holds it to a list: a router account picked with the
 * model, or `model@account`. In a pool that is the pool's list; with none, the router's own accounts, or the picked one
 * alone. Undefined when the pick holds the turn to none, or the turn runs another model. A pick its router doesn't list
 * right now holds the turn to none: the turn moves on, and any account that is on for Chat may answer.
 */
export function accountsPickMayAsk(
  entry: SessionPinAccountLike | undefined,
  store: AuthProfileStore,
  params: { provider: string; modelId: string | undefined; poolId?: string },
): string[] | undefined {
  if (!entry?.modelOverride?.trim()) {
    return undefined;
  }
  const { provider, modelId, poolId } = params;
  if (modelId && !isSameModelOn(provider, parsePinnedModelOverride(entry.modelOverride).model, modelId)) {
    return undefined;
  }
  const profileId = resolveStoredSessionPinProfileId({ ...entry, store });
  if (profileId && isPendingRouterDropIfSingleStore(profileId, (id) => Boolean(store.profiles[id]))) {
    return undefined;
  }
  return profileId && profileId === namedUserAccountPinOf(entry)
    ? resolvePinnedTurnAllowedProfiles({
        store,
        profileId,
        provider,
        ...(modelId ? { modelId } : {}),
        ...(poolId ? { poolId } : {}),
      })
    : undefined;
}

/**
 * A chat's picked account when it can't be used and no other account may answer for this model in its place. The call is
 * refused with that account's own reason, and the pick stays saved.
 */
export function pickedAccountOffAlone(
  entry: SessionPinAccountLike | undefined,
  store: AuthProfileStore,
  params: PickedAccountTurn & { provider: string; poolId?: string },
): string | undefined {
  const off = namedAccountOff({ store, profileId: namedUserAccountPinOf(entry), ...params });
  if (!off) {
    return undefined;
  }
  const allowedProfiles = accountsPickMayAsk(entry, store, params);
  const others = resolveAuthProfileOrder({
    store,
    ...params,
    ...(allowedProfiles ? { allowedProfiles } : {}),
    routableFor: "chat",
    named: [off.profileId],
  });
  return others.length === 0 ? off.profileId : undefined;
}

/**
 * The account a person picked for this chat, when a call on `provider` may use no other account: its extension is not
 * confirmed installed (`credentialExtensionState`), or it is switched off with no other to ask. Undefined when the
 * ordinary rules apply.
 */
export function pickedAccountToHold(
  entry: SessionEntry | undefined,
  store: AuthProfileStore,
  provider: string | undefined,
  poolId: string | undefined,
  turn: PickedAccountTurn,
): string | undefined {
  if (!provider) {
    return undefined;
  }
  const id = pinnedAccountExtensionNotConfirmedInstalled(entry, store)?.profileId;
  if (id && isProfileIdForProvider(id, provider) && isOverrideInActivePool(id, poolId)) {
    return id;
  }
  return pickedAccountOffAlone(entry, store, { ...turn, provider, ...(poolId ? { poolId } : {}) });
}

/**
 * Whether an account of the provider that serves the model is still on in Arc, one paused in its router included. While
 * one is, a picked model stays the chat's; with none, the chat moves once to the default. A pool's list draws the line.
 */
export function accountLeftOnInArc(params: {
  store: AuthProfileStore;
  provider: string;
  modelId: string;
  poolId?: string;
  now?: number;
}): boolean {
  const { store } = params;
  return listProfilesForProvider(store, params.provider).some(
    (id) =>
      isOverrideInActivePool(id, params.poolId) &&
      store.profiles[id]?.type !== "machine" &&
      accountUsableInArc(store, id) &&
      !isOperatorDisableActive(store.operatorDisabled?.[id], params.now ?? Date.now()) &&
      virtualAccountServesModel(store.profiles[id], params.modelId),
  );
}
