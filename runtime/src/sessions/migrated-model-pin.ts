/**
 * Lazy single-session redirect for legacy model pins (`providerOverride: "cliproxy"`
 * or unambiguous `cliproxy/<model>` in `migrated_model_refs`).
 *
 * Mirrors `superseded-model-pin.ts`: zero full scans, O(1) lookup from the
 * revision-cached `migrated_model_refs` table in `routing.db`, in-memory rewrite
 * on the entry in hand, and an off-path compare-and-swap point update for that
 * single session row when `storePath` and `sessionKey` are provided.
 *
 * Ready for Phase 2's `reconcileSessionModelPin`.
 */

import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { lookupMigratedModelRef, lookupMigratedProfile } from "../agents/routing/migration-redirects.js";
import { plainConnectionOfAccountServes } from "../agents/routing/plain-connection-serves.js";
import { formatChainEntry, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { parseVirtualAccountProfileId } from "../canon/provider-account-subject.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { trackOffPathEntryWrite } from "./off-path-entry-writes.js";

const log = createSubsystemLogger("model-router");

let storeRuntimePromise: Promise<typeof import("../config/sessions/store.runtime.js")> | undefined;
function loadStoreRuntime() {
  storeRuntimePromise ??= import("../config/sessions/store.runtime.js");
  return storeRuntimePromise;
}

const inFlight = new Set<string>();

export type MigratedSessionModelPinMatch = {
  beforeProvider?: string;
  beforeModel: string;
  afterProvider?: string;
  afterModel: string;
  /** True when the session's legacy `authProfileOverride` was consumed by this redirect and should be cleared. */
  clearAuthProfileOverride?: boolean;
  /** True when the pin moves off a router's plain connection, onto one of that router's accounts. */
  leftPlainConnection?: boolean;
  fromRef: string;
  toRef: string;
};

function parseModelRef(raw: string): { provider: string; model: string } | undefined {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return undefined;
  }
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  return provider && model ? { provider, model } : undefined;
}

function defaultHasAuthProfile(profileId: string, agentDir?: string): boolean {
  try {
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    return Boolean(store.profiles?.[profileId]);
  } catch {
    return false;
  }
}

function defaultPlainConnectionOn(accountProfileId: string, agentDir?: string): boolean {
  try {
    return plainConnectionOfAccountServes(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
      accountProfileId,
    );
  } catch {
    return false;
  }
}

/**
 * Pure check for whether a session's model pin matches `migrated_model_refs`.
 * Supports both split pins (`providerOverride: "cliproxy"`, `modelOverride: "m"`)
 * and combined pins (`modelOverride: "cliproxy/m"` without `providerOverride`),
 * preserving any trailing `[thinking]` or remapped `@profile` suffix.
 *
 * When the target carries a `@profile` constraint, verifies that profile still
 * exists in the auth store so a stale redirect after removing a router never
 * steers a chat pin onto a dead `:via:` account (plans/router-accounts/plan.md, D-1201).
 *
 * A pin on a router's plain connection stays there while that connection serves it (`plainConnectionOfAccountServes`):
 * stored redirects outlive the switch, so it is read here, at use. `plainConnectionOn` takes the account the pin would
 * move to.
 */
export function resolveMigratedSessionModelPin(
  entry: Pick<SessionEntry, "providerOverride" | "modelOverride" | "authProfileOverride"> | undefined,
  resolveMigratedModelRef: (modelRef: string) => string | undefined = lookupMigratedModelRef,
  resolveMigratedProfile: (profileId: string) => string | undefined = lookupMigratedProfile,
  hasProfile: (profileId: string) => boolean = defaultHasAuthProfile,
  plainConnectionOn: (accountProfileId: string) => boolean = defaultPlainConnectionOn,
): MigratedSessionModelPinMatch | undefined {
  if (!entry) {
    return undefined;
  }
  const rawModelInput = entry.modelOverride?.trim();
  if (!rawModelInput) {
    return undefined;
  }
  const {
    ref: withoutThinking,
    thinking,
    harness,
    invalidThinking,
    invalidHarness,
  } = splitTrailingThinkingLevel(rawModelInput);
  if (invalidThinking !== undefined || invalidHarness !== undefined) {
    return undefined;
  }
  const { model: rawModel, profile: rawProfile } = splitTrailingAuthProfile(withoutThinking.trim());
  if (!rawModel) {
    return undefined;
  }
  const rawProvider = entry.providerOverride?.trim();

  let fromRef: string | undefined;
  let combinedShape = false;
  if (rawProvider) {
    const prefix = `${rawProvider.toLowerCase()}/`;
    const modelPart = rawModel.toLowerCase().startsWith(prefix) ? rawModel.slice(prefix.length).trim() : rawModel;
    if (!modelPart) {
      return undefined;
    }
    fromRef = `${rawProvider}/${modelPart}`;
  } else {
    const parsed = parseModelRef(rawModel);
    if (!parsed) {
      return undefined;
    }
    fromRef = `${parsed.provider}/${parsed.model}`;
    combinedShape = true;
  }

  const entryAuthProfile = entry.authProfileOverride?.trim() || undefined;
  const effectiveRawProfile = rawProfile ?? entryAuthProfile;
  const migratedProfile = effectiveRawProfile ? resolveMigratedProfile(effectiveRawProfile) : undefined;
  const oldProvider = normalizeProviderIdForAuth(parseModelRef(fromRef)?.provider ?? "");
  const rawProfileColon = effectiveRawProfile ? effectiveRawProfile.indexOf(":") : -1;
  const rawProfileProvider =
    effectiveRawProfile && rawProfileColon > 0
      ? normalizeProviderIdForAuth(effectiveRawProfile.slice(0, rawProfileColon))
      : undefined;
  const isParentConnectionPin = Boolean(
    effectiveRawProfile && !migratedProfile && rawProfileProvider && oldProvider && rawProfileProvider === oldProvider,
  );

  let toRef: string | undefined;
  if (migratedProfile) {
    const viaMatch = /:via:[^:]+:([^:]+)$/u.exec(migratedProfile);
    const viaPrefix = viaMatch?.[1]?.trim();
    const parsedFrom = parseModelRef(fromRef);
    if (viaPrefix && parsedFrom) {
      toRef = resolveMigratedModelRef(`${parsedFrom.provider}/${viaPrefix}/${parsedFrom.model}`);
    }
    toRef ??= resolveMigratedModelRef(fromRef);
  } else if (isParentConnectionPin && effectiveRawProfile) {
    // Require an exact connection-scoped mapping (`cliproxy/<model>@cliproxy:default`) so a
    // second router connection with the same provider can never hijack this pin.
    toRef = resolveMigratedModelRef(`${fromRef}@${effectiveRawProfile}`);
  } else {
    toRef = resolveMigratedModelRef(fromRef);
  }
  if (!toRef) {
    return undefined;
  }
  const { model: targetBare, profile: targetProfile } = splitTrailingAuthProfile(toRef);
  const target = parseModelRef(targetBare);
  if (!target) {
    return undefined;
  }

  let nextProfile = effectiveRawProfile;
  if (effectiveRawProfile) {
    if (migratedProfile) {
      nextProfile = migratedProfile;
    } else if (isParentConnectionPin) {
      // Never drop a parent-connection pin to a bare `upstream/model` ref: either carry the
      // resolved `:via:` account constraint or leave the pin untouched.
      if (!targetProfile) {
        return undefined;
      }
      nextProfile = targetProfile;
    }
  } else if (targetProfile) {
    // Carry the migrated `:via:` account pin so same-upstream direct or other-router accounts
    // can never be selected in place of the source router connection.
    nextProfile = targetProfile;
  }

  // Never redirect a session pin onto a removed/absent profile (e.g. a stale `:via:` account
  // after removing a router and re-adding it client-key-only): keep the pin on its own connection.
  if (nextProfile && !hasProfile(nextProfile)) {
    return undefined;
  }

  const leftPlainConnection =
    !migratedProfile &&
    (!effectiveRawProfile || isParentConnectionPin) &&
    parseVirtualAccountProfileId(nextProfile) !== undefined;
  if (leftPlainConnection && nextProfile && plainConnectionOn(nextProfile)) {
    return undefined;
  }
  const clearAuthProfileOverride = Boolean(entryAuthProfile && (!rawProfile || entryAuthProfile !== nextProfile));
  const baseAfterModel = combinedShape ? `${target.provider}/${target.model}` : target.model;
  const withProfile = nextProfile ? `${baseAfterModel}@${nextProfile}` : baseAfterModel;
  const afterProvider = combinedShape ? undefined : target.provider;
  const afterModel = formatChainEntry(withProfile, thinking, harness ?? null);
  if (entry.providerOverride === afterProvider && entry.modelOverride === afterModel && !clearAuthProfileOverride) {
    return undefined;
  }
  return {
    beforeProvider: entry.providerOverride,
    beforeModel: entry.modelOverride!,
    afterProvider,
    afterModel,
    ...(clearAuthProfileOverride ? { clearAuthProfileOverride: true } : {}),
    ...(leftPlainConnection ? { leftPlainConnection: true } : {}),
    fromRef,
    toRef: nextProfile ? `${target.provider}/${target.model}@${nextProfile}` : `${target.provider}/${target.model}`,
  };
}

/**
 * Lazily redirect a migrated legacy model pin on a single session entry.
 * Rewrites `entry` in memory immediately and persists that single row off-path
 * with compare-and-swap when `storePath` and `sessionKey` are provided.
 */
export function redirectMigratedSessionModelPin(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
  resolveMigratedModelRef?: (modelRef: string) => string | undefined;
  resolveMigratedProfile?: (profileId: string) => string | undefined;
  hasProfile?: (profileId: string) => boolean;
  plainConnectionOn?: (accountProfileId: string) => boolean;
  agentDir?: string;
}): boolean {
  const { entry } = params;
  const hasProfile = params.hasProfile ?? ((profileId: string) => defaultHasAuthProfile(profileId, params.agentDir));
  const match = resolveMigratedSessionModelPin(
    entry,
    params.resolveMigratedModelRef,
    params.resolveMigratedProfile,
    hasProfile,
    params.plainConnectionOn ?? ((accountProfileId) => defaultPlainConnectionOn(accountProfileId, params.agentDir)),
  );
  if (!entry || !match) {
    return false;
  }

  if (match.afterProvider === undefined) {
    delete entry.providerOverride;
  } else {
    entry.providerOverride = match.afterProvider;
  }
  entry.modelOverride = match.afterModel;
  const repinNotice = match.leftPlainConnection
    ? {
        oldModel: match.fromRef,
        // The model alone, never the account's id.
        newModel: splitTrailingAuthProfile(match.toRef).model,
        reason: "its router's accounts are now separate accounts in Arc, so this chat uses one of them",
        // A read that saves nothing gives the same time on every poll.
        at: params.storePath && params.sessionKey ? Date.now() : (entry.updatedAt ?? 0),
        keepsChoice: true as const,
      }
    : undefined;
  if (repinNotice) {
    entry.repinNotice = repinNotice;
  }
  if (match.clearAuthProfileOverride) {
    delete entry.authProfileOverride;
    delete entry.authProfileOverrideSource;
  }

  const { storePath, sessionKey } = params;
  const flightKey = storePath && sessionKey ? `${storePath}\u0000${sessionKey}` : undefined;
  if (!flightKey || inFlight.has(flightKey)) {
    return true;
  }
  inFlight.add(flightKey);
  const write = loadStoreRuntime()
    .then(({ updateSessionStoreEntry }) =>
      updateSessionStoreEntry({
        storePath: storePath!,
        sessionKey: sessionKey!,
        // Compare-and-swap: replace only while the row still holds the migrated pin.
        update: async (current) => {
          if (current.providerOverride !== match.beforeProvider || current.modelOverride !== match.beforeModel) {
            return null;
          }
          return {
            providerOverride: match.afterProvider,
            modelOverride: match.afterModel,
            ...(repinNotice ? { repinNotice } : {}),
            ...(match.clearAuthProfileOverride
              ? { authProfileOverride: undefined, authProfileOverrideSource: undefined }
              : {}),
          };
        },
      }),
    )
    .then((updated) => {
      if (updated?.modelOverride === match.afterModel && updated?.providerOverride === match.afterProvider) {
        log.info(`redirected chat ${sessionKey} pin from ${match.fromRef} to ${match.toRef}`);
      }
    })
    .catch((err) => {
      log.warn(
        `migrated-model-pin redirect for chat ${sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      inFlight.delete(flightKey);
    });
  trackOffPathEntryWrite(write);
  return true;
}
