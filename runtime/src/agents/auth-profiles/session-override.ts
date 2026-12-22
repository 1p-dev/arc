import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../model-selection.js";
import { sessionCacheColdAt } from "../pi-embedded-runner/run/session-cache-cold.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  isPoolListFenced,
  readAccountPool,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../routing/pools-store.js";
import { isAbsentDirectSubscriptionProfile } from "./extension-ready.js";
import { settleSessionAccountForTurn } from "./place-moving-session.js";
import { sessionAccountSource } from "./place-session-account.js";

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
}) {
  const { sessionEntry, sessionStore, sessionKey, storePath } = params;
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
function isOverrideInActivePool(profileId: string, activePoolId: string | undefined): boolean {
  // Every pool's own list, Default's included once it exists (D-1207 review P2-5).
  if (!isPoolListFenced(activePoolId)) {
    return true;
  }
  try {
    const pool = readAccountPool(activePoolId || DEFAULT_ACCOUNT_POOL_ID);
    return Boolean(pool?.accountOrder.includes(profileId));
  } catch {
    return false;
  }
}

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
  /** Optional active account pool ID (D-1203) to fence sticky/placed accounts strictly to the active pool. */
  poolId?: string;
}): Promise<string | undefined> {
  const { cfg, provider, modelId, agentDir, sessionEntry, sessionStore, sessionKey, storePath } = params;
  const activePoolId = params.poolId?.trim() || undefined;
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
      const order = resolveAuthProfileOrder({
        cfg,
        store,
        provider,
        ...(modelId && !isUserPin ? { modelId } : {}),
        poolId: activePoolId,
        routableFor: "chat",
        ...(isUserPin ? { named: [current] } : {}),
      });
      return order.includes(current) ? current : undefined;
    }
    return sessionEntry?.authProfileOverride;
  }

  const store = ensureAuthProfileStore(agentDir, {
    allowKeychainPrompt: false,
  });
  const storedOverride = sessionEntry.authProfileOverride?.trim() || undefined;
  if (
    storedOverride &&
    isAbsentDirectSubscriptionProfile(store.profiles[storedOverride], normalizeProviderIdForAuth(provider)) &&
    isOverrideInActivePool(storedOverride, activePoolId)
  ) {
    // Keep a session's subscription pin (user or auto) intact when its direct
    // subscription extension is unmounted: never return undefined, clear it, or
    // silently rewrite it onto a direct paid api_key (D-1205 Choice #3). The
    // runner sees the pin and fails closed with extension_not_installed.
    return storedOverride;
  }
  // The session's account is a sticky choice made by itself, so an account kept
  // out of automatic use is not kept as the sticky one -- unless the user named
  // it. An override with no recorded source is read as the user's own, as below.
  const namedByUser = storedOverride && sessionAccountSource(sessionEntry) === "user" ? storedOverride : undefined;
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    ...(modelId && !namedByUser ? { modelId } : {}),
    ...(activePoolId ? { poolId: activePoolId } : {}),
    routableFor: "chat",
    ...(namedByUser ? { named: [namedByUser] } : {}),
  });
  const current = sessionEntry.authProfileOverride?.trim();
  const unusable =
    current &&
    (!store.profiles[current] ||
      !isProfileForProvider({ provider, profileId: current, store }) ||
      (order.length > 0 && !order.includes(current)) ||
      (hasHardPoolFence && !order.includes(current)));
  // A turn stopped on no pool at all (its inherited pool can't be confirmed)
  // leaves the chat's chosen account alone.
  if (unusable && activePoolId !== UNREADABLE_ACCOUNT_POOL_ID) {
    await clearSessionAuthProfileOverride({
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
    });
  }

  if (order.length === 0) {
    return undefined;
  }

  // The operator's own chat may take an account kept back under `reserve`.
  let written = settleSessionAccountForTurn({
    entry: sessionEntry,
    cfg,
    store,
    provider,
    ...(modelId ? { modelId } : {}),
    ...(activePoolId ? { poolId: activePoolId } : {}),
    mayUseReserved: true,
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
    sessionEntry.authProfileOverride = written;
    sessionEntry.authProfileOverrideSource = "auto";
    sessionEntry.authProfileOverrideCompactionCount = sessionEntry.compactionCount ?? 0;
    sessionEntry.updatedAt = Date.now();
  }
  if (written) {
    sessionStore[sessionKey] = sessionEntry;
    if (storePath) {
      await (await loadSessionStoreRuntime()).upsertSessionStoreEntry({ storePath, sessionKey, entry: sessionEntry });
    }
  }

  return sessionEntry.authProfileOverride?.trim() || undefined;
}
