import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { isProfileInCooldown } from "../auth-profiles/usage.js";
import { normalizeProviderId } from "../model-selection.js";
import { placeSessionAccount } from "./place-session-account.js";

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

export async function resolveSessionAuthProfileOverride(params: {
  cfg: PlayerOneConfig;
  provider: string;
  agentDir: string;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  isNewSession: boolean;
}): Promise<string | undefined> {
  const { cfg, provider, agentDir, sessionEntry, sessionStore, sessionKey, storePath, isNewSession } = params;
  if (!sessionEntry || !sessionStore || !sessionKey) {
    return sessionEntry?.authProfileOverride;
  }

  const store = ensureAuthProfileStore(agentDir, {
    allowKeychainPrompt: false,
  });
  // The session's account is a sticky choice made by itself, so an account kept
  // out of automatic use is not kept as the sticky one -- unless the user named
  // it. An override with no recorded source is read as the user's own, as below.
  const storedOverride = sessionEntry.authProfileOverride?.trim() || undefined;
  const namedByUser =
    storedOverride &&
    (sessionEntry.authProfileOverrideSource ??
      (typeof sessionEntry.authProfileOverrideCompactionCount === "number" ? "auto" : "user")) === "user"
      ? storedOverride
      : undefined;
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    routableFor: "chat",
    ...(namedByUser ? { named: [namedByUser] } : {}),
  });
  let current = sessionEntry.authProfileOverride?.trim();

  if (current && !store.profiles[current]) {
    await clearSessionAuthProfileOverride({
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
    });
    current = undefined;
  }

  if (current && !isProfileForProvider({ provider, profileId: current, store })) {
    await clearSessionAuthProfileOverride({
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
    });
    current = undefined;
  }

  if (current && order.length > 0 && !order.includes(current)) {
    await clearSessionAuthProfileOverride({
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
    });
    current = undefined;
  }

  if (order.length === 0) {
    return undefined;
  }

  const pickFirstAvailable = () => order.find((profileId) => !isProfileInCooldown(store, profileId)) ?? order[0];
  const pickNextAvailable = (active: string) => {
    const startIndex = order.indexOf(active);
    if (startIndex < 0) {
      return pickFirstAvailable();
    }
    for (let offset = 1; offset <= order.length; offset += 1) {
      const candidate = order[(startIndex + offset) % order.length];
      if (!isProfileInCooldown(store, candidate)) {
        return candidate;
      }
    }
    return order[startIndex] ?? order[0];
  };

  const compactionCount = sessionEntry.compactionCount ?? 0;
  const storedCompaction =
    typeof sessionEntry.authProfileOverrideCompactionCount === "number"
      ? sessionEntry.authProfileOverrideCompactionCount
      : compactionCount;

  const source =
    sessionEntry.authProfileOverrideSource ??
    (typeof sessionEntry.authProfileOverrideCompactionCount === "number" ? "auto" : current ? "user" : undefined);
  if (source === "user" && current && !isNewSession) {
    return current;
  }

  // A session with no account, or whose account is cooled, is placed (placer.ts):
  // by default on the account with the most room, not the first in the order.
  // The operator's own chat may take an account kept back under `reserve`.
  const place = () => placeSessionAccount({ cfg, store, provider, mayUseReserved: true }) ?? pickFirstAvailable();
  let next = current;
  if (isNewSession) {
    next = current ? pickNextAvailable(current) : place();
  } else if (current && compactionCount > storedCompaction) {
    next = pickNextAvailable(current);
  } else if (!current || isProfileInCooldown(store, current)) {
    next = place();
  }

  if (!next) {
    return current;
  }
  const shouldPersist =
    next !== sessionEntry.authProfileOverride ||
    sessionEntry.authProfileOverrideSource !== "auto" ||
    sessionEntry.authProfileOverrideCompactionCount !== compactionCount;
  if (shouldPersist) {
    sessionEntry.authProfileOverride = next;
    sessionEntry.authProfileOverrideSource = "auto";
    sessionEntry.authProfileOverrideCompactionCount = compactionCount;
    sessionEntry.updatedAt = Date.now();
    sessionStore[sessionKey] = sessionEntry;
    if (storePath) {
      await (await loadSessionStoreRuntime()).upsertSessionStoreEntry({ storePath, sessionKey, entry: sessionEntry });
    }
  }

  return next;
}
