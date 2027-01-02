import { profilesRefusingModel } from "../../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { noteFastModeAccount, noteFastModeAccountGone } from "../../config/sessions/fast-mode-account.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { PICKED_ACCOUNT_CLEARED } from "../../sessions/pin-drop-notice.js";
import { noteRouterOffMove } from "../../sessions/provider-off-notice.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../auth-profiles/store.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../model-selection.js";
import { sessionCacheColdAt } from "../pi-embedded-runner/run/session-cache-cold.js";
import { switchedOffRouterOf } from "../providers/switched-off.js";
import { isRoutingStoreAvailable } from "../routing/pool-fence-seen.js";
import { isPoolListFenced, UNREADABLE_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import {
  isNamedAccountPinSource,
  isPendingRouterDropIfSingleStore,
  isProfileIdForProvider,
  pendingRouterDropSessionPin,
  removedDirectAccountRecordIfSingleStore,
} from "../routing/removed-account-refusal.js";
import { agentNamedAccountOfRow } from "./agent-named-account.js";
import { dropAgentNamedAccount, withoutAgentNamedAccount } from "./drop-agent-named-account.js";
import { isAbsentDirectSubscriptionProfile, isCredentialExtensionNotConfirmedInstalled } from "./extension-ready.js";
import { isOverrideInActivePool, namedAccountOff } from "./named-account-off.js";
import { accountInSavedModel } from "./payer-affinity.js";
import { accountsPickMayAsk, pickedAccountOffAlone } from "./picked-account-hold.js";
import { settleSessionAccountForTurn } from "./place-moving-session.js";
import { sessionAccountSource } from "./place-session-account.js";
import { planOwnStopMatcher } from "./plan-own-stop.js";
import { selectAuthProfile } from "./select.js";
import type { AuthProfileStore } from "./types.js";

export { isOverrideInActivePool } from "./named-account-off.js";

let sessionStoreRuntimePromise: Promise<typeof import("../../config/sessions/store.runtime.js")> | undefined;

function loadSessionStoreRuntime() {
  sessionStoreRuntimePromise ??= import("../../config/sessions/store.runtime.js");
  return sessionStoreRuntimePromise;
}

function isProfileForProvider(params: {
  provider: string;
  profileId: string;
  store: ReturnType<typeof ensureAuthProfileStore>;
}): boolean {
  const entry = params.store.profiles[params.profileId];
  if (!entry?.provider) {
    return false;
  }
  return normalizeProviderId(entry.provider) === normalizeProviderId(params.provider);
}

export async function clearSessionAuthProfileOverride(params: {
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  storePath?: string;
  agentDir?: string;
  store?: AuthProfileStore;
  /** The model this turn starts on, for the notice a chat gets when the account it loses was picked by a person. */
  model: { provider: string; modelId?: string };
}) {
  const { sessionEntry, sessionStore, sessionKey, storePath } = params;
  // Nothing automatic erases a deliberate user pin to a removed account.
  const existing = sessionEntry.authProfileOverride?.trim();
  if (existing && isNamedAccountPinSource(sessionAccountSource(sessionEntry))) {
    const store = params.store ?? ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
    if (
      (!store.profiles[existing] &&
        (removedDirectAccountRecordIfSingleStore(existing, (id) => Boolean(store.profiles[id])) ||
          isPendingRouterDropIfSingleStore(existing, (id) => Boolean(store.profiles[id])) ||
          Boolean(getAuthStoreLoadError(params.agentDir) || getAuthStoreLoadError(undefined)))) ||
      (store.profiles[existing] && isCredentialExtensionNotConfirmedInstalled(store.profiles[existing]))
    ) {
      return;
    }
    // Told once, as a chat whose picked model moved is (`sessions/repin-notice-delivery.ts`). The model stays the same.
    const model = [params.model.provider, params.model.modelId].filter(Boolean).join("/");
    sessionEntry.repinNotice = {
      oldModel: model,
      newModel: model,
      reason: PICKED_ACCOUNT_CLEARED,
      at: Date.now(),
      accountOnly: true,
    };
  }
  if (existing) {
    noteFastModeAccountGone(sessionEntry, existing, Date.now());
  }
  delete sessionEntry.authProfileOverride;
  delete sessionEntry.authProfileOverrideSource;
  delete sessionEntry.authProfileOverrideCompactionCount;
  sessionEntry.updatedAt = Date.now();
  sessionStore[sessionKey] = sessionEntry;
  if (storePath) {
    // Single-key, so a single-key write (#735). The mutator only ever assigned
    // `store[sessionKey]`; reading and re-writing the whole map to do it was the
    // cost of the only primitive that existed when this was written.
    await (await loadSessionStoreRuntime()).upsertSessionStoreEntry({ storePath, sessionKey, entry: sessionEntry });
  }
}

/**
 * The account a chat's turn runs on (an operator's chat, a channel, a cron session, a side question),
 * settled by the same rule as the `agent` path (`settleSessionAccountForTurn`): placed once, then kept until it cannot
 * serve, and moved for free when the turn may move and the session's cache has gone cold on a full account.
 * A row's account that no longer exists, belongs to another provider or is out of the provider's order is cleared
 * first.
 */
export async function resolveSessionAuthProfileOverride(params: {
  cfg: PlayerOneConfig;
  provider: string;
  modelId?: string;
  agentDir: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  /**
   * A turn is about to start and no run is active for the session, so a quiet session whose cache has gone cold may
   * move for free (account placement, part 6). Unset for every other caller: a steer or follow-up while a run is
   * active (whose requests keep the cache warm though the row's last turn is old), or a side question.
   */
  coldMove?: { agentId?: string };
  /** A turn starts and no run is active (`settleSessionAccountForTurn`), for a caller that gives no `coldMove`. */
  startsTurn?: boolean;
  /** Optional active account pool ID (D-1203) to fence sticky/placed accounts strictly to the active pool. */
  poolId?: string;
  /** True when the resolved pool is fail-closed because the pool or project store could not be read. */
  poolStoreUnavailableFenced?: boolean;
  /**
   * True for background/heartbeat turns that must not clear or overwrite the chat's stored
   * `authProfileOverride`: resolve an account for this turn only without mutating `sessionEntry`.
   */
  preserveStoredOverride?: boolean;
  /**
   * The account the turn's route names beside its model (`provider/model@account`, in the default or a rule). It pays,
   * so a session with no account of its own gets none placed over it, as on the `agent` path.
   */
  routeProfileId?: string;
  /** The account written in the parent chat's model, for a thread that runs on that model and has none on its row. */
  parentModelAccountId?: string;
  /** The turn names an account of its own (a job's `model@account`): a waiting pick of the chat never takes its place. */
  turnNamesAccount?: boolean;
}): Promise<string | undefined> {
  const { cfg, provider, modelId, agentDir, sessionStore, sessionKey, storePath } = params;
  // An account no person named gives way when only a person may pick it: on the row for a turn that may write it, on a
  // copy for one that may not.
  const readRowStore = () => ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  const row = params.sessionEntry;
  const readsOnly = params.preserveStoredOverride || !sessionStore || !sessionKey;
  const activePoolId = params.poolId?.trim() || undefined;
  const turn = { cfg, ...(modelId ? { modelId } : {}), ...(activePoolId ? { poolId: activePoolId } : {}) };
  if (row && !readsOnly && agentNamedAccountOfRow(row)) {
    dropAgentNamedAccount(row, readRowStore(), turn);
  }
  const sessionEntry = row && readsOnly ? withoutAgentNamedAccount(row, readRowStore, turn) : row;
  const hasHardPoolFence = isPoolListFenced(activePoolId);
  if (!sessionEntry || !sessionStore || !sessionKey) {
    if (hasHardPoolFence && sessionEntry?.authProfileOverride) {
      const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const current = sessionEntry.authProfileOverride.trim();
      if (
        isAbsentDirectSubscriptionProfile(store.profiles[current], normalizeProviderIdForAuth(provider)) &&
        isOverrideInActivePool(current, activePoolId)
      ) {
        return current;
      }
      const isUserPin = sessionAccountSource(sessionEntry) === "user";
      if (
        isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
        !store.profiles[current] &&
        removedDirectAccountRecordIfSingleStore(current, (id) => Boolean(store.profiles[id]))
      ) {
        if (isProfileIdForProvider(current, provider)) {
          return current;
        }
        const otherOrder = resolveAuthProfileOrder({
          cfg,
          store,
          provider,
          ...(modelId ? { modelId } : {}),
          poolId: activePoolId,
          routableFor: "chat",
        });
        return otherOrder.find((id) => !isProfileUnavailableForModel(store, id, modelId)) ?? otherOrder[0];
      }
      const pickOff = isUserPin
        ? namedAccountOff({ store, profileId: current, provider, ...(activePoolId ? { poolId: activePoolId } : {}) })
        : undefined;
      const mayAsk = pickOff
        ? accountsPickMayAsk(sessionEntry, store, { provider, modelId, poolId: activePoolId })
        : undefined;
      const order = resolveAuthProfileOrder({
        cfg,
        store,
        provider,
        ...(modelId && (!isUserPin || pickOff) ? { modelId } : {}),
        ...(mayAsk ? { allowedProfiles: mayAsk } : {}),
        poolId: activePoolId,
        routableFor: "chat",
        ...(isUserPin ? { named: [current] } : {}),
      });
      // A picked account that is switched off, with no other to ask, stays the turn's, which is refused with its reason.
      return order.includes(current) || (pickOff && order.length === 0) ? current : undefined;
    }
    return sessionEntry?.authProfileOverride;
  }

  const store = ensureAuthProfileStore(agentDir, {
    allowKeychainPrompt: false,
  });
  const storedOverride = sessionEntry.authProfileOverride?.trim() || undefined;
  if (
    storedOverride &&
    isOverrideInActivePool(storedOverride, activePoolId) &&
    (isAbsentDirectSubscriptionProfile(store.profiles[storedOverride], normalizeProviderIdForAuth(provider)) ||
      (isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
        Boolean(store.profiles[storedOverride]) &&
        isCredentialExtensionNotConfirmedInstalled(store.profiles[storedOverride])))
  ) {
    if (normalizeProviderIdForAuth(store.profiles[storedOverride].provider) === normalizeProviderIdForAuth(provider)) {
      // Keep a session's subscription pin (user or auto) or any operator-picked account pin
      // intact when its required extension/adapter is confirmed not installed.
      return storedOverride;
    }
    // A run with its own model on another provider omits the missing-extension pin for this
    // run only without clearing or overwriting the chat's stored row.
    const otherOrder = resolveAuthProfileOrder({
      cfg,
      store,
      provider,
      ...(modelId ? { modelId } : {}),
      ...(activePoolId ? { poolId: activePoolId } : {}),
      routableFor: "chat",
    });
    if (otherOrder.length === 0 || params.routeProfileId) {
      return undefined;
    }
    return otherOrder.find((profileId) => !isProfileUnavailableForModel(store, profileId, modelId)) ?? otherOrder[0];
  }
  if (
    storedOverride &&
    isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
    !store.profiles[storedOverride]
  ) {
    const isRemoved = Boolean(
      removedDirectAccountRecordIfSingleStore(storedOverride, (id) => Boolean(store.profiles[id])),
    );
    const isPendingDrop =
      !isRemoved && isPendingRouterDropIfSingleStore(storedOverride, (id) => Boolean(store.profiles[id]));
    if (isRemoved || isPendingDrop) {
      if (isRemoved && isProfileIdForProvider(storedOverride, provider)) {
        // Keep a user pin intact when the account has a removal record: never clear it
        // or silently replace it with an auto pin. The runner refuses with account_removed.
        return storedOverride;
      }
      if (params.routeProfileId) {
        return undefined;
      }
      if (isPendingDrop) {
        // Only accounts that are only when picked are left: the pick stays the turn's, which is refused for it.
        const alone = params.turnNamesAccount
          ? undefined
          : pickedAccountOffAlone(sessionEntry, store, {
              cfg,
              provider,
              modelId,
              ...(activePoolId ? { poolId: activePoolId } : {}),
            });
        if (alone) {
          return alone;
        }
        // The row keeps the pick. This run's account is the one a run with nothing picked takes
        // (`pi-embedded-runner/run.ts`), so a message and a side question are paid by the same account on every path.
        return selectAuthProfile({
          cfg,
          store,
          provider,
          ...(modelId ? { modelId } : {}),
          ...(activePoolId ? { poolId: activePoolId } : {}),
          routableFor: "chat",
          exclude: new Set(
            modelId ? profilesRefusingModel({ provider, modelId, profileIds: Object.keys(store.profiles) }) : [],
          ),
          isPastPlanStop: planOwnStopMatcher({ cfg, store, provider }),
        }).profileId;
      }
      // Keep the chat's stored row intact while a run on another provider picks an account of its own.
      const otherOrder = resolveAuthProfileOrder({
        cfg,
        store,
        provider,
        ...(modelId ? { modelId } : {}),
        ...(activePoolId ? { poolId: activePoolId } : {}),
        routableFor: "chat",
      });
      return otherOrder.find((profileId) => !isProfileUnavailableForModel(store, profileId, modelId)) ?? otherOrder[0];
    }
  }
  // The session's account is a sticky choice made by itself, so an account kept
  // out of automatic use is not kept as the sticky one -- unless the user named
  // it. An override with no recorded source is read as the user's own, as below.
  const namedByUser = storedOverride && sessionAccountSource(sessionEntry) === "user" ? storedOverride : undefined;
  // A pick that is on is kept whatever the model; for one that can't be used, only an account that serves the model may
  // answer.
  const pickOff = namedAccountOff({
    store,
    profileId: namedByUser,
    provider,
    ...(activePoolId ? { poolId: activePoolId } : {}),
  });
  const mayAsk = pickOff
    ? accountsPickMayAsk(sessionEntry, store, {
        provider,
        modelId,
        ...(activePoolId ? { poolId: activePoolId } : {}),
      })
    : undefined;
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    ...(modelId && (!namedByUser || pickOff) ? { modelId } : {}),
    ...(mayAsk ? { allowedProfiles: mayAsk } : {}),
    ...(activePoolId ? { poolId: activePoolId } : {}),
    routableFor: "chat",
    ...(namedByUser ? { named: [namedByUser] } : {}),
  });
  // A picked account that is switched off, with no other to ask: the pick stays saved, and the turn is refused with that
  // account's own reason. An account that is on for Chat answers in its place below. With no pool, a picked router
  // account holds the turn to its router's accounts: one that is on for Chat answers the turn, and the pick stays.
  if (pickOff && (order.length === 0 || (mayAsk && !isPoolListFenced(activePoolId)))) {
    return namedByUser;
  }
  // One picked with the model that its router doesn't list right now, with no account on for Chat: refused the same way.
  const waitingPick = pendingRouterDropSessionPin(sessionEntry, (id) => Boolean(store.profiles[id]));
  if (
    waitingPick &&
    !params.routeProfileId &&
    !params.turnNamesAccount &&
    pickedAccountOffAlone(sessionEntry, store, {
      cfg,
      provider,
      modelId,
      ...(activePoolId ? { poolId: activePoolId } : {}),
    }) === waitingPick
  ) {
    return waitingPick;
  }
  // The same for an account picked with the model (`model@account`): none is placed on the chat in its place.
  const accountInModel =
    accountInSavedModel(sessionEntry.modelOverride, { provider, modelId }) ?? params.parentModelAccountId;
  if (
    !namedByUser &&
    accountInModel &&
    pickedAccountOffAlone({ modelOverride: sessionEntry.modelOverride }, store, {
      cfg,
      provider,
      modelId,
      ...(activePoolId ? { poolId: activePoolId } : {}),
    })
  ) {
    return undefined;
  }
  // Behind a switched-off router: the pick stays saved, and the run takes another account that is on for Chat.
  if (pickOff?.code === "router_switched_off") {
    return namedByUser;
  }
  // The account written in the chat's model, as a move to a default that names one writes it: it pays for a chat with no
  // account of its own. It isn't written on the row. At a limit the run leaves it, and writes where the chat went, as it
  // does for one the route names. A turn whose route or job names an account asks that one.
  const inModel = params.routeProfileId || params.turnNamesAccount ? undefined : accountInModel;
  const namedInModel = inModel && order.includes(inModel) ? inModel : undefined;
  const current = sessionEntry.authProfileOverride?.trim();
  const leaving = current ?? inModel;
  const leftRouter = leaving && !params.preserveStoredOverride ? switchedOffRouterOf(store, leaving) : undefined;
  const unusable =
    current &&
    (!store.profiles[current] ||
      !isProfileForProvider({ provider, profileId: current, store }) ||
      (order.length > 0 && !order.includes(current)) ||
      (hasHardPoolFence && !order.includes(current)));
  const poolStoreUnreadable = Boolean(
    params.poolStoreUnavailableFenced || (hasHardPoolFence && !isRoutingStoreAvailable()),
  );
  if (params.preserveStoredOverride) {
    if (current && !unusable) {
      return current;
    }
    if (namedInModel) {
      return namedInModel;
    }
    if (order.length === 0 || params.routeProfileId) {
      return undefined;
    }
    return order.find((profileId) => !isProfileUnavailableForModel(store, profileId, modelId)) ?? order[0];
  }
  // A turn stopped on no pool at all (its inherited pool can't be confirmed) or while
  // the pool store is unreadable leaves the chat's chosen account alone.
  if (unusable && activePoolId !== UNREADABLE_ACCOUNT_POOL_ID && !poolStoreUnreadable) {
    await clearSessionAuthProfileOverride({
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      agentDir,
      store,
      model: { provider, ...(modelId ? { modelId } : {}) },
    });
  }

  if (namedInModel && !sessionEntry.authProfileOverride?.trim()) {
    return namedInModel;
  }
  if (order.length === 0 || (params.routeProfileId && !sessionEntry.authProfileOverride?.trim())) {
    return undefined;
  }

  if (poolStoreUnreadable) {
    if (params.routeProfileId && unusable) {
      return undefined;
    }
    return order.find((profileId) => !isProfileUnavailableForModel(store, profileId, modelId)) ?? order[0];
  }

  let written = settleSessionAccountForTurn({
    entry: sessionEntry,
    cfg,
    store,
    provider,
    ...(modelId ? { modelId } : {}),
    ...(activePoolId ? { poolId: activePoolId } : {}),
    ...(params.startsTurn ? { startsTurn: true } : {}),
    ...((params.routeProfileId ?? inModel) ? { namedByRoute: params.routeProfileId ?? inModel } : {}),
    ...(inModel && !current ? { leaves: inModel } : {}),
    ...(params.coldMove
      ? {
          coldMove: { cacheColdAt: sessionCacheColdAt({ cfg, entry: sessionEntry, agentId: params.coldMove.agentId }) },
        }
      : {}),
  });
  if (!written && !sessionEntry.authProfileOverride?.trim()) {
    // Nothing the placer could take (every account cooled, or one stored under a provider alias): the first
    // available in the order, as the placer's own, so the turn still has an account.
    written = order.find((profileId) => !isProfileUnavailableForModel(store, profileId, modelId)) ?? order[0];
    noteFastModeAccount(sessionEntry, inModel ?? written, Date.now());
    sessionEntry.authProfileOverride = written;
    sessionEntry.authProfileOverrideSource = "auto";
    sessionEntry.authProfileOverrideCompactionCount = sessionEntry.compactionCount ?? 0;
    sessionEntry.updatedAt = Date.now();
  }
  if (written) {
    if (leftRouter && written !== leaving) {
      noteRouterOffMove(sessionEntry, { router: leftRouter, provider, ...(modelId ? { modelId } : {}) });
    }
    sessionStore[sessionKey] = sessionEntry;
    if (storePath) {
      await (await loadSessionStoreRuntime()).upsertSessionStoreEntry({ storePath, sessionKey, entry: sessionEntry });
    }
  }

  return sessionEntry.authProfileOverride?.trim() || undefined;
}
