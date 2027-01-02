/**
 * Unified single-session model pin reconciliation (D-1203; plan 02-availability-and-routing.md §3).
 *
 * One entry point for every reader (turn paths `commands/agent.ts` & `auto-reply/reply/model-selection.ts`,
 * plus chat open/poll `gateway/server-methods/chat.ts`):
 *   1. Lazy single-session migrated pin redirect (`migrated-model-pin.ts`, zero full scans),
 *   2. Superseded catalogue model redirect (`superseded-model-pin.ts`),
 *   3. Unified availability check (`evaluateAvailability`):
 *      - Enabled & ready (including operator picks of "Only when picked" models): pin wins;
 *        clears any prior `temporaryFallback` badge on recovery.
 *      - Enabled & temporarily unavailable (`cooldown_account_model`, `cooldown_account`,
 *        `connection_unreachable`): keeps the pin intact and records `temporaryFallback` for this turn.
 *      - Disabled (`disabled_provider`, `disabled_account`, `disabled_upstream`,
 *        `disabled_model_for_kind`, `disabled_capability_for_pool`, `not_in_pool`,
 *        `model_not_served_by_account`, `not_used_in_arc`, `not_connected`): lazily repins once to the active
 *        enabled default from `resolveRoute`, clears the stale pin, persists via CAS, and emits `repinNotice`.
 */

import { dropAgentNamedAccount } from "../agents/auth-profiles/drop-agent-named-account.js";
import { isCredentialExtensionNotConfirmedInstalled } from "../agents/auth-profiles/extension-ready.js";
import { namedAccountOff } from "../agents/auth-profiles/named-account-off.js";
import {
  parsePinnedModelOverride,
  resolvePayerAffinityProfiles,
  resolveStoredSessionPinProfileId,
} from "../agents/auth-profiles/payer-affinity.js";
import { accountLeftOnInArc } from "../agents/auth-profiles/picked-account-hold.js";
import { sessionAccountSource } from "../agents/auth-profiles/place-session-account.js";
import { placedAccountsForKind, storedAccountPlace } from "../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { evaluateAvailability, type EvaluateAvailabilityDeps } from "../agents/availability/evaluate.js";
import { modelKey } from "../agents/model-key.js";
import { modelNotOfferedText } from "../agents/model-not-offered.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import {
  discoveredRowsServingCanonical,
  listDiscoveredModelIdsForProvider,
} from "../agents/providers/discovered-model-metadata.js";
import {
  isVirtualAccountProfileId,
  parseVirtualAccountProfileId,
} from "../agents/providers/virtual-account-adapter.js";
import { chatRoutingContext } from "../agents/routing/chat-context.js";
import { plainConnectionOfAccountServes } from "../agents/routing/plain-connection-serves.js";
import { isRoutingStoreAvailable } from "../agents/routing/pool-fence-seen.js";
import { isPoolListFenced } from "../agents/routing/pools-store.js";
import {
  isNamedAccountPinSource,
  isProfileIdForProvider,
  pendingRouterDropSessionPin,
  removedDirectAccountRecordIfSingleStore,
} from "../agents/routing/removed-account-refusal.js";
import type { RepinNotice, TemporaryFallbackNotice } from "../agents/routing/route-decision.js";
import {
  nearestOfferedModel,
  type ResolvedRoute,
  resolveProviderConnectivity,
  resolveRoute,
} from "../agents/routing/router.js";
import type { ResolvedPoolRef } from "../agents/routing/session-pool-rule.js";
import { readOperatorIgnoredModelKeys } from "../agents/routing/store.js";
import type { AvailabilityQuery, AvailabilityReasonCode, AvailabilityVerdict } from "../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { redirectMigratedSessionModelPin } from "./migrated-model-pin.js";
import { readModelInitiatedBy } from "./model-initiated-by.js";
import { applyModelOverrideToSessionEntry } from "./model-overrides.js";
import { trackOffPathEntryWrite } from "./off-path-entry-writes.js";
import { PICKED_ACCOUNT_CLEARED } from "./pin-drop-notice.js";
import { supersedablePinRef, supersedeSessionModelPin } from "./superseded-model-pin.js";

const log = createSubsystemLogger("model-router");

let storeRuntimePromise: Promise<typeof import("../config/sessions/store.runtime.js")> | undefined;
function loadStoreRuntime() {
  storeRuntimePromise ??= import("../config/sessions/store.runtime.js");
  return storeRuntimePromise;
}

const repinInFlight = new Set<string>();

export type ReconcileSessionModelPinDeps = {
  evaluate?: (query: AvailabilityQuery, deps?: EvaluateAvailabilityDeps) => AvailabilityVerdict;
  evaluateDeps?: EvaluateAvailabilityDeps;
  resolveDefaultRoute?: () => ResolvedRoute;
  resolveMigratedModelRef?: (modelRef: string) => string | undefined;
  now?: () => number;
};

export type ReconcileSessionModelPinResult = {
  changed: boolean;
  migrated: boolean;
  superseded: boolean;
  /** The pin's `provider/model` before a superseded pin moved to its successor, when one moved. */
  supersededFrom?: string;
  repinned: boolean;
  repinNotice?: RepinNotice;
  temporaryFallback?: TemporaryFallbackNotice;
};

function isTemporaryLimitReason(reason: AvailabilityReasonCode): boolean {
  return reason === "cooldown_account_model" || reason === "cooldown_account" || reason === "connection_unreachable";
}

/**
 * Availability reasons where `reconcileSessionModelPin` lazily repins once to the
 * active enabled default and emits `repinNotice`.
 *
 * Deliberately excludes:
 * - `not_connected` (CLI backends, unseeded test stores, or `player-one-provider` which keeps its pin),
 * - `disabled_provider` and `model_ignored` (`commands/agent.ts` #488 and ruling 25 keep the pin
 *   and emit `preDispatchFallbackTransition` so the chat returns automatically when re-enabled).
 */
function shouldLazilyRepinReason(reason: AvailabilityReasonCode): boolean {
  return (
    reason === "disabled_model_for_kind" ||
    reason === "disabled_capability_for_pool" ||
    reason === "disabled_account" ||
    reason === "disabled_upstream" ||
    reason === "not_in_pool" ||
    reason === "model_not_served_by_account" ||
    // Off in Arc (T-1206): moved once, never back when it is turned on again (no surprise moves, D-1203 §3).
    reason === "not_used_in_arc"
  );
}

function readPinRef(
  entry: SessionEntry,
  store?: AuthProfileStore | null,
): { provider: string; model: string; profileId?: string } | undefined {
  const rawModelInput = entry.modelOverride?.trim();
  if (!rawModelInput) {
    return undefined;
  }
  const parsedPin = parsePinnedModelOverride(rawModelInput);
  const rawModel = parsedPin.model;
  if (!rawModel) {
    return undefined;
  }
  const profileId = resolveStoredSessionPinProfileId({
    modelOverride: rawModelInput,
    authProfileOverride: entry.authProfileOverride,
    authProfileOverrideSource: entry.authProfileOverrideSource,
    ...(entry.authProfileOverride
      ? {
          store: store !== undefined ? store : ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }),
        }
      : {}),
  });
  const rawProvider = entry.providerOverride?.trim();
  if (rawProvider) {
    const prefix = `${rawProvider.toLowerCase()}/`;
    const model = rawModel.toLowerCase().startsWith(prefix) ? rawModel.slice(prefix.length).trim() : rawModel;
    return model ? { provider: rawProvider, model, ...(profileId ? { profileId } : {}) } : undefined;
  }
  const slash = rawModel.indexOf("/");
  if (slash > 0 && slash < rawModel.length - 1) {
    const provider = rawModel.slice(0, slash).trim();
    const model = rawModel.slice(slash + 1).trim();
    return provider && model ? { provider, model, ...(profileId ? { profileId } : {}) } : undefined;
  }
  return undefined;
}

function findSameModelRepinTarget(params: {
  cfg: PlayerOneConfig | undefined;
  pin: { provider: string; model: string; profileId?: string };
  poolId?: string;
  caller: AvailabilityQuery["caller"];
  now: number;
  evaluate: (query: AvailabilityQuery, deps?: EvaluateAvailabilityDeps) => AvailabilityVerdict;
  evaluateDeps?: EvaluateAvailabilityDeps;
}): { provider: string; model: string } | undefined {
  const usableByItself = (modelRef: AvailabilityQuery["modelRef"]): boolean => {
    const verdict = params.evaluate(
      {
        kind: "chat",
        modelRef,
        ...(params.poolId ? { poolId: params.poolId } : {}),
        caller: params.caller,
        now: params.now,
      },
      params.evaluateDeps,
    );
    return verdict.enabled && verdict.automatic && verdict.readyProfiles.length > 0;
  };
  // Another account of the pin's own provider first: the chat keeps its model and only the account changes.
  if (usableByItself({ provider: params.pin.provider, model: params.pin.model })) {
    return { provider: params.pin.provider, model: params.pin.model };
  }

  const canonicalRef = `${params.pin.provider}/${params.pin.model}`;
  const preferredProvider = params.pin.profileId
    ? parseVirtualAccountProfileId(params.pin.profileId)?.adapter.trim().toLowerCase()
    : undefined;
  const connectivity = resolveProviderConnectivity(params.cfg ?? {});
  const connected = new Set(connectivity.ids.map((id) => normalizeProviderIdForAuth(id)));
  if (params.evaluateDeps?.store?.profiles) {
    for (const cred of Object.values(params.evaluateDeps.store.profiles)) {
      const id = cred?.provider ? normalizeProviderIdForAuth(cred.provider) : "";
      if (id && !connectivity.disabled.has(id)) {
        connected.add(id);
      }
    }
  }

  const candidates: Array<{ provider: string; id: string }> = [];
  const seen = new Set<string>();
  const pushCandidate = (provider: string, id: string) => {
    const key = `${provider.toLowerCase()}/${id.toLowerCase()}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push({ provider, id });
  };

  // Prefer the same router adapter first (e.g. a router re-added client-key-only), then any
  // other connected discovered provider serving the same canonical model (D-1201: a pin means the model).
  const canonicalMatches = discoveredRowsServingCanonical(canonicalRef);
  if (preferredProvider) {
    for (const row of canonicalMatches) {
      if (normalizeProviderIdForAuth(row.provider) === preferredProvider) {
        pushCandidate(row.provider, row.id);
      }
    }
    for (const id of listDiscoveredModelIdsForProvider(preferredProvider)) {
      if (id.toLowerCase() === params.pin.model.toLowerCase()) {
        pushCandidate(preferredProvider, id);
      }
    }
  }
  for (const row of canonicalMatches) {
    pushCandidate(row.provider, row.id);
  }

  for (const candidate of candidates) {
    if (!connected.has(normalizeProviderIdForAuth(candidate.provider))) {
      continue;
    }
    if (usableByItself({ provider: candidate.provider, model: candidate.id })) {
      return { provider: candidate.provider, model: candidate.id };
    }
  }
  return undefined;
}

function defaultRouteFor(params: {
  cfg: PlayerOneConfig | undefined;
  entry: SessionEntry;
  sessionKey?: string;
  poolId?: string;
  resolvedPool?: ResolvedPoolRef;
  deps?: ReconcileSessionModelPinDeps;
}): ResolvedRoute {
  if (params.deps?.resolveDefaultRoute) {
    return params.deps.resolveDefaultRoute();
  }
  const baseContext = params.sessionKey
    ? chatRoutingContext({ sessionKey: params.sessionKey, entry: params.entry })
    : {};
  const barePoolDiffers =
    !params.resolvedPool &&
    params.poolId !== undefined &&
    params.poolId.trim().toLowerCase() !== baseContext.poolId?.trim().toLowerCase();
  const context = barePoolDiffers
    ? (() => {
        const {
          sessionPoolAssignedBy: _dropAssignedBy,
          sessionPoolInheritedFromOperator: _dropInheritedMark,
          ...withoutRowProvenance
        } = baseContext;
        return { ...withoutRowProvenance, poolId: params.poolId };
      })()
    : {
        ...baseContext,
        ...(params.resolvedPool ? { resolvedPool: params.resolvedPool } : {}),
      };
  return resolveRoute({ cfg: params.cfg, context });
}

function persistRepinCas(params: {
  storePath: string;
  sessionKey: string;
  beforeProvider: string | undefined;
  beforeModel: string | undefined;
  target: { provider: string; model: string };
  repinNotice: RepinNotice;
}): void {
  const flightKey = `${params.storePath}\u0000${params.sessionKey}\u0000repin`;
  if (repinInFlight.has(flightKey)) {
    return;
  }
  repinInFlight.add(flightKey);
  const write = loadStoreRuntime()
    .then(({ mutateSessionStoreEntry }) =>
      mutateSessionStoreEntry({
        storePath: params.storePath,
        sessionKey: params.sessionKey,
        mutate: (current) => {
          if (
            !current ||
            current.providerOverride !== params.beforeProvider ||
            current.modelOverride !== params.beforeModel
          ) {
            return undefined;
          }
          const next: SessionEntry = { ...current };
          // A repin moves the pin, not who chose it: Auto's, an agent's and a rule's pins keep their stamp, and a
          // promoted fallback stays one, so none of them reads as the operator's own pick (which alone may use a
          // router connection).
          const initiatedBy = readModelInitiatedBy(current.modelInitiatedBy);
          applyModelOverrideToSessionEntry({
            entry: next,
            selection: { provider: params.target.provider, model: params.target.model },
            ...(initiatedBy ? { initiatedBy } : {}),
            ...(current.modelRule ? { modelRule: current.modelRule } : {}),
          });
          if (current.modelPromotedFrom !== undefined) {
            next.modelPromotedFrom = current.modelPromotedFrom;
          }
          if (parsePinnedModelOverride(params.target.model).profileId) {
            next.modelAccountByArc = true;
          }
          next.repinNotice = params.repinNotice;
          return next;
        },
      }),
    )
    .then((updated) => {
      if (updated?.providerOverride === params.target.provider && updated.modelOverride === params.target.model) {
        log.info(
          `repinned chat ${params.sessionKey} from ${params.repinNotice.oldModel} to ${params.repinNotice.newModel}: ${params.repinNotice.reason}`,
        );
      }
    })
    .catch((err) => {
      log.warn(
        `repin persist for chat ${params.sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      repinInFlight.delete(flightKey);
    });
  trackOffPathEntryWrite(write);
}

function persistTemporaryFallbackClear(params: {
  storePath: string;
  sessionKey: string;
  expectedPinnedModel: string;
}): void {
  const flightKey = `${params.storePath}\u0000${params.sessionKey}\u0000clear-temp-fb`;
  if (repinInFlight.has(flightKey)) {
    return;
  }
  repinInFlight.add(flightKey);
  const write = loadStoreRuntime()
    .then(({ updateSessionStoreEntry }) =>
      updateSessionStoreEntry({
        storePath: params.storePath,
        sessionKey: params.sessionKey,
        update: async (current) => {
          if (
            !current.temporaryFallback?.active ||
            current.temporaryFallback.pinnedModel !== params.expectedPinnedModel
          ) {
            return null;
          }
          return {
            temporaryFallback: undefined,
            poolFenceNoticeSentKey: undefined,
            fallbackNoticeSelectedModel: undefined,
            fallbackNoticeActiveModel: undefined,
            fallbackNoticeReason: undefined,
          };
        },
      }),
    )
    .catch((err) => {
      log.warn(
        `clear temporary fallback for chat ${params.sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      repinInFlight.delete(flightKey);
    });
  trackOffPathEntryWrite(write);
}

/** The accounts store a pin is read against: the one the caller injected, else the agent's, else none. */
function pinAuthStore(deps: ReconcileSessionModelPinDeps | undefined): AuthProfileStore | null {
  if (deps?.evaluateDeps?.store !== undefined) {
    return deps.evaluateDeps.store;
  }
  try {
    return ensureAuthProfileStore(deps?.evaluateDeps?.agentDir, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

/**
 * The two redirects a pin takes before it is read, in order: a migrated legacy
 * ref, then a superseded model. Shared by the turn's reconcile and the
 * read-only preview so the two cannot drift; with no store path neither
 * redirect persists.
 */
function applyPinRedirects(params: {
  entry: SessionEntry;
  store: AuthProfileStore | null;
  storePath?: string;
  sessionKey?: string;
  deps?: Pick<ReconcileSessionModelPinDeps, "resolveMigratedModelRef">;
}): { migrated: boolean; superseded: boolean; supersededFrom?: string } {
  const { entry, store } = params;
  const migrated = redirectMigratedSessionModelPin({
    entry,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    ...(params.deps?.resolveMigratedModelRef ? { resolveMigratedModelRef: params.deps.resolveMigratedModelRef } : {}),
    hasProfile: (profileId) => Boolean(store?.profiles?.[profileId]),
    plainConnectionOn: (accountProfileId) => store !== null && plainConnectionOfAccountServes(store, accountProfileId),
  });
  const beforeSupersede = supersedablePinRef(entry);
  const superseded = supersedeSessionModelPin({
    entry,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
  });
  return {
    migrated,
    superseded,
    ...(superseded && beforeSupersede
      ? { supersededFrom: `${beforeSupersede.provider}/${beforeSupersede.model}` }
      : {}),
  };
}

/**
 * Reconcile a single session entry's model pin and return full details (migrated, superseded,
 * repinned with `repinNotice`, or kept pin with `temporaryFallback`). Zero full scans.
 */
export function reconcileSessionModelPinDetailed(params: {
  entry: SessionEntry | undefined;
  cfg: PlayerOneConfig | undefined;
  storePath?: string;
  sessionKey?: string;
  poolId?: string;
  resolvedPool?: ResolvedPoolRef;
  /**
   * Whether a lazy repin (Case 3) may be persisted back to the session store.
   * Turn paths leave this true; read paths (`chat.activity`, `chat.history`)
   * pass `false` so merely opening a chat never rewrites its stored pin.
   */
  persistRepin?: boolean;
  /**
   * Only for a turn, on a copy of the row: moves off a pick whose account may be deleted in its router. Without it, such
   * a pick and what the chat was told about it stay as they are, so a page shows them.
   */
  passOverWaitingPick?: boolean;
  deps?: ReconcileSessionModelPinDeps;
}): ReconcileSessionModelPinResult {
  const empty: ReconcileSessionModelPinResult = {
    changed: false,
    migrated: false,
    superseded: false,
    repinned: false,
  };
  // Harness chats store their model on `acp.runtimeOptions.model` beside the pin:
  // rewriting `providerOverride`/`modelOverride` alone would leave the two out of step.
  if (!params.entry || params.entry.acp) {
    return empty;
  }
  const entry = params.entry;
  const store = pinAuthStore(params.deps);
  const agentDir = params.deps?.evaluateDeps?.agentDir;
  const storeUnreadable =
    params.deps?.evaluateDeps?.store === undefined &&
    Boolean(getAuthStoreLoadError(agentDir) || getAuthStoreLoadError(undefined));
  const { migrated, superseded, supersededFrom } = applyPinRedirects({
    entry,
    store,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    deps: params.deps,
  });

  // As the row is stored: a repin is saved only over this (`persistRepinCas`).
  const storedModel = entry.modelOverride;
  const chatPoolId = params.resolvedPool?.poolId ?? params.poolId;
  dropAgentNamedAccount(entry, store, { cfg: params.cfg, ...(chatPoolId ? { poolId: chatPoolId } : {}) });
  const pin = readPinRef(entry, store);
  if (!pin) {
    return {
      changed: migrated || superseded,
      migrated,
      superseded,
      ...(supersededFrom ? { supersededFrom } : {}),
      repinned: false,
    };
  }

  if (
    !params.passOverWaitingPick &&
    store &&
    pendingRouterDropSessionPin(entry, (id) => Boolean(store.profiles?.[id]))
  ) {
    return {
      changed: migrated || superseded,
      migrated,
      superseded,
      ...(supersededFrom ? { supersededFrom } : {}),
      repinned: false,
    };
  }

  const now = params.deps?.now?.() ?? Date.now();
  // A rule's model is no pick, so like an agent's it may not run on an account that is only when picked.
  const caller = entry.modelInitiatedBy === "agent" || entry.modelInitiatedBy === "rule" ? "agent" : "operator";
  const evaluate = params.deps?.evaluate ?? evaluateAvailability;
  const pinAllowedProfileIds = (() => {
    if (!pin.profileId) {
      return undefined;
    }
    return resolvePayerAffinityProfiles({
      store,
      profileId: pin.profileId,
      provider: pin.provider,
      modelId: pin.model,
      ...(params.poolId ? { poolId: params.poolId } : {}),
      includeSameConnectionSiblings: true,
      // One that is only when picked never answers for the picked one, and is still an account left on.
      onlyWhenPickedToo: true,
    });
  })();
  const found = evaluate(
    {
      kind: "chat",
      modelRef: { provider: pin.provider, model: pin.model },
      ...(pinAllowedProfileIds ? { allowedProfileIds: pinAllowedProfileIds } : {}),
      ...(params.poolId ? { poolId: params.poolId } : {}),
      caller,
      now,
    },
    params.deps?.evaluateDeps,
  );

  const leavesOffAccount =
    store !== null &&
    (entry.modelInitiatedBy === "auto" || entry.modelPromotedFrom !== undefined) && // An agent's may have a yes.
    (found.reason === "only_when_picked_account" || found.reason === "billing_hold") &&
    found.readyProfiles.some((id) => storedAccountPlace(store, id, "chat") === "not_routable") &&
    placedAccountsForKind({ store, provider: pin.provider, kind: "chat", modelId: pin.model }).length === 0;
  const verdict = leavesOffAccount ? { ...found, enabled: false, reason: "disabled_account" as const } : found;
  const pinnedRef = `${pin.provider}/${pin.model}`;

  // Case 1: Pin is enabled and has ready profiles (including operator picks of "Only when picked").
  // Pin wins! If the session previously held a temporaryFallback badge, clear it on recovery.
  if (verdict.enabled && verdict.readyProfiles.length > 0) {
    let clearedTempFallback = false;
    if (entry.temporaryFallback?.active) {
      delete entry.temporaryFallback;
      // The episode ends here: passed over again later, the chat is told again.
      delete entry.poolFenceNoticeSentKey;
      delete entry.fallbackNoticeSelectedModel;
      delete entry.fallbackNoticeActiveModel;
      delete entry.fallbackNoticeReason;
      clearedTempFallback = true;
      if (params.storePath && params.sessionKey) {
        persistTemporaryFallbackClear({
          storePath: params.storePath,
          sessionKey: params.sessionKey,
          expectedPinnedModel: pinnedRef,
        });
      }
    }
    return {
      changed: migrated || superseded || clearedTempFallback,
      migrated,
      superseded,
      ...(supersededFrom ? { supersededFrom } : {}),
      repinned: false,
    };
  }

  // Case 2: Pin is enabled, but all accounts are temporarily limited (cooldown or router unreachable).
  // Keep the pin intact, fail over for this turn only, and emit `temporaryFallback`.
  if (verdict.enabled && verdict.readyProfiles.length === 0 && isTemporaryLimitReason(verdict.reason)) {
    const defaultRoute = defaultRouteFor({
      cfg: params.cfg,
      entry,
      sessionKey: params.sessionKey,
      poolId: params.poolId,
      deps: params.deps,
    });
    const fallbackCandidate =
      defaultRoute.source !== "none"
        ? `${defaultRoute.primary.provider}/${defaultRoute.primary.model}` !== pinnedRef
          ? `${defaultRoute.primary.provider}/${defaultRoute.primary.model}`
          : defaultRoute.fallbacks.find((ref) => ref.toLowerCase() !== pinnedRef.toLowerCase())
        : undefined;
    const temporaryFallback: TemporaryFallbackNotice = {
      active: true,
      pinnedModel: pinnedRef,
      fallbackModel: fallbackCandidate ?? pinnedRef,
      reason: verdict.reason,
      ...(verdict.retryAt !== undefined ? { retryAt: verdict.retryAt } : {}),
    };
    entry.temporaryFallback = temporaryFallback;
    return {
      changed: migrated || superseded,
      migrated,
      superseded,
      ...(supersededFrom ? { supersededFrom } : {}),
      repinned: false,
      temporaryFallback,
    };
  }

  // Case 3: Pin is genuinely disabled by kind/account/pool state (`verdict.enabled === false`).
  // Lazily repin once to the active enabled default and emit `repinNotice` (never mass-scan).
  // Operator-ignored models (ruling 25) keep their pin so `commands/agent.ts` routes around them
  // with `preDispatchFallbackTransition` and returns automatically when unignored.
  const isOperatorIgnored = (() => {
    if (verdict.reason !== "disabled_model_for_kind") {
      return false;
    }
    try {
      return readOperatorIgnoredModelKeys().has(modelKey(pin.provider, pin.model));
    } catch {
      return false;
    }
  })();
  // A session pinned to a missing `:via:` virtual account with no removal record has
  // `reason: "not_connected"` because its allowed profile set holds zero live accounts.
  // Lazily repin it to the active default.
  const isMissingPinnedViaProfile = Boolean(
    !storeUnreadable &&
    pin.profileId &&
    isVirtualAccountProfileId(pin.profileId) &&
    store &&
    !store.profiles?.[pin.profileId],
  );
  // A chat pinned to a removed account (`model@<account>` or user `authProfileOverride`,
  // direct or `:via:` router account) with a `removed_accounts` record must keep its pin
  // so the next turn stops and asks instead of lazily moving to default.
  const pinnedAccountCandidate =
    pin.profileId?.trim() ||
    (entry.authProfileOverride && isNamedAccountPinSource(sessionAccountSource(entry))
      ? entry.authProfileOverride.trim()
      : undefined);
  const isRemovedDirectPinnedAccount = Boolean(
    pinnedAccountCandidate &&
    store &&
    !store.profiles?.[pinnedAccountCandidate] &&
    isProfileIdForProvider(pinnedAccountCandidate, pin.provider) &&
    removedDirectAccountRecordIfSingleStore(pinnedAccountCandidate, (id) => Boolean(store.profiles?.[id])),
  );
  const isMissingExtensionPinnedAccount = Boolean(
    pinnedAccountCandidate &&
    store?.profiles?.[pinnedAccountCandidate] &&
    isProfileIdForProvider(pinnedAccountCandidate, pin.provider) &&
    isCredentialExtensionNotConfirmedInstalled(store.profiles[pinnedAccountCandidate]),
  );
  const effectivePinPoolId = params.resolvedPool?.poolId ?? params.poolId;
  const poolStoreUnreadable = Boolean(
    params.resolvedPool?.storeUnavailableFenced || (isPoolListFenced(effectivePinPoolId) && !isRoutingStoreAvailable()),
  );
  // A picked account that can't be used keeps its pick while an account is left on in Arc for the model. The turn asks
  // that one where it is on for Chat and the turn may use it (in a pool, the pool's accounts; with none, those of the
  // picked account's router), and is refused with the picked account's own reason otherwise.
  const keepsOffPick = Boolean(
    (verdict.reason === "not_used_in_arc" || verdict.reason === "disabled_upstream") &&
    store &&
    namedAccountOff({
      store,
      profileId: pinnedAccountCandidate,
      provider: pin.provider,
      ...(effectivePinPoolId ? { poolId: effectivePinPoolId } : {}),
    }) &&
    accountLeftOnInArc({
      store,
      provider: pin.provider,
      modelId: pin.model,
      now,
      ...(effectivePinPoolId ? { poolId: effectivePinPoolId } : {}),
    }),
  );
  if (
    !verdict.enabled &&
    !keepsOffPick &&
    (shouldLazilyRepinReason(verdict.reason) || (verdict.reason === "not_connected" && isMissingPinnedViaProfile)) &&
    !isOperatorIgnored &&
    !isRemovedDirectPinnedAccount &&
    !isMissingExtensionPinnedAccount &&
    !poolStoreUnreadable
  ) {
    const sameModelTarget =
      verdict.reason === "not_connected" && isMissingPinnedViaProfile
        ? findSameModelRepinTarget({
            cfg: params.cfg,
            pin,
            poolId: params.resolvedPool?.poolId ?? params.poolId,
            caller,
            now,
            evaluate,
            evaluateDeps: params.deps?.evaluateDeps,
          })
        : undefined;
    const targetSelection = sameModelTarget
      ? { provider: sameModelTarget.provider, model: sameModelTarget.model, profileId: undefined }
      : (() => {
          const defaultRoute = defaultRouteFor({
            cfg: params.cfg,
            entry,
            sessionKey: params.sessionKey,
            poolId: params.poolId,
            resolvedPool: params.resolvedPool,
            deps: params.deps,
          });
          if (defaultRoute.source === "none" && defaultRoute.poolRefused) {
            return undefined;
          }
          // A model the connection doesn't offer moves within its own provider while that has one to offer: the default
          // may lead with another provider, which is not what the person picked.
          if (
            verdict.reason === "model_not_served_by_account" &&
            defaultRoute.primary?.provider.toLowerCase() !== pin.provider.toLowerCase()
          ) {
            const nearest = nearestOfferedModel({
              cfg: params.cfg,
              store,
              poolId: params.resolvedPool?.poolId ?? params.poolId,
              provider: pin.provider,
              model: pin.model,
            });
            if (nearest) {
              return { ...nearest, profileId: undefined };
            }
          }
          if (defaultRoute.source === "none") {
            return undefined;
          }
          return {
            provider: defaultRoute.primary.provider,
            model: defaultRoute.primary.model,
            profileId: defaultRoute.primaryProfileId,
          };
        })();
    if (targetSelection) {
      const nextRef = `${targetSelection.provider}/${targetSelection.model}`;
      const targetModel = targetSelection.profileId
        ? `${targetSelection.model}@${targetSelection.profileId}`
        : targetSelection.model;
      const sameModelAndProfile =
        nextRef.toLowerCase() === pinnedRef.toLowerCase() &&
        (targetSelection.profileId ?? undefined) === (pin.profileId ?? undefined);
      if (!sameModelAndProfile) {
        const beforeProvider = entry.providerOverride;
        const beforeModel = storedModel;
        // Capture before applyModelOverrideToSessionEntry mutates entry.updatedAt so
        // read-only views (persistRepin: false) emit a stable notice timestamp across polls.
        const stableNoticeAt = entry.updatedAt ?? 0;
        const accountOnly = sameModelTarget !== undefined && nextRef.toLowerCase() === pinnedRef.toLowerCase();
        const repinNotice: RepinNotice = {
          oldModel: pinnedRef,
          newModel: nextRef,
          ...(accountOnly ? { accountOnly: true as const } : {}),
          reason: accountOnly
            ? PICKED_ACCOUNT_CLEARED
            : verdict.reason === "model_not_served_by_account"
              ? modelNotOfferedText(pin.provider, pin.model)
              : verdict.explanation,
          at: params.persistRepin === false ? stableNoticeAt : now,
        };
        if (params.persistRepin === false && !sameModelTarget) {
          applyModelOverrideToSessionEntry({
            entry,
            selection: { isDefault: true },
          });
        } else {
          // Keeps who chose the pin (see `persistRepinCas`).
          const initiatedBy = readModelInitiatedBy(entry.modelInitiatedBy);
          const promotedFrom = entry.modelPromotedFrom;
          applyModelOverrideToSessionEntry({
            entry,
            selection: {
              provider: targetSelection.provider,
              model: targetModel,
            },
            ...(initiatedBy ? { initiatedBy } : {}),
            ...(entry.modelRule ? { modelRule: entry.modelRule } : {}),
          });
          if (promotedFrom !== undefined) {
            entry.modelPromotedFrom = promotedFrom;
          }
          if (targetSelection.profileId) {
            entry.modelAccountByArc = true;
          }
        }
        entry.repinNotice = repinNotice;
        if (params.persistRepin !== false && params.storePath && params.sessionKey) {
          persistRepinCas({
            storePath: params.storePath,
            sessionKey: params.sessionKey,
            beforeProvider,
            beforeModel,
            target: { provider: targetSelection.provider, model: targetModel },
            repinNotice,
          });
        }
        return {
          changed: true,
          migrated,
          superseded,
          ...(supersededFrom ? { supersededFrom } : {}),
          repinned: true,
          repinNotice,
        };
      }
    }
  }

  return {
    changed: migrated || superseded,
    migrated,
    superseded,
    ...(supersededFrom ? { supersededFrom } : {}),
    repinned: false,
  };
}

/** Returns true when any pin update changed the entry. No scan and no full store read: only `entry` is touched. */
export function reconcileSessionModelPin(params: {
  entry: SessionEntry | undefined;
  cfg: PlayerOneConfig | undefined;
  storePath?: string;
  sessionKey?: string;
  poolId?: string;
  resolvedPool?: ResolvedPoolRef;
  persistRepin?: boolean;
  deps?: ReconcileSessionModelPinDeps;
}): boolean {
  return reconcileSessionModelPinDetailed(params).changed;
}

export type SessionModelPinPreview = {
  /** The pin a turn would run, `provider/model`, after the redirects below. */
  model: string;
  /** The pin's account, when it names one. */
  profileId?: string;
  /** The pin as stored, `provider/model`, when a migrated-ref redirect would move it. */
  migratedFrom?: string;
  /** The pin before a superseded move, `provider/model`, when its model is superseded. */
  supersededFrom?: string;
  /** The entry as the turn would see it after the redirects: a copy, never the stored row. */
  entry: SessionEntry;
};

/**
 * The chat's pin as its next turn would read it, with nothing written: the
 * same migrated-ref and superseded redirects `reconcileSessionModelPinDetailed`
 * runs first, applied to a copy of the entry and with no store path, so neither
 * redirect persists. The availability step after them is left out: it needs a
 * live verdict and may repin, which a read must not do. Undefined for a chat
 * with no pin, and for a harness chat (whose model the reconcile leaves alone).
 */
export function previewSessionModelPin(params: {
  entry: SessionEntry | undefined;
  deps?: Pick<ReconcileSessionModelPinDeps, "resolveMigratedModelRef" | "evaluateDeps">;
}): SessionModelPinPreview | undefined {
  if (!params.entry || params.entry.acp || !params.entry.modelOverride?.trim()) {
    return undefined;
  }
  const entry: SessionEntry = structuredClone(params.entry);
  const store = pinAuthStore(params.deps);
  const stored = readPinRef(entry, store);
  const { migrated, supersededFrom } = applyPinRedirects({ entry, store, deps: params.deps });
  const pin = readPinRef(entry, store);
  if (!pin) {
    return undefined;
  }
  return {
    model: `${pin.provider}/${pin.model}`,
    ...(pin.profileId ? { profileId: pin.profileId } : {}),
    ...(migrated && stored ? { migratedFrom: `${stored.provider}/${stored.model}` } : {}),
    ...(supersededFrom ? { supersededFrom } : {}),
    entry,
  };
}
