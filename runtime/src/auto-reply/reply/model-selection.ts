import { storedPinOrderUse } from "../../agents/auth-profiles/account-use-refusal.js";
import { withoutAgentNamedAccount } from "../../agents/auth-profiles/drop-agent-named-account.js";
import {
  isCredentialExtensionNotConfirmedInstalled,
  pinnedAccountExtensionNotConfirmedInstalled,
  pinnedAccountMissingExtension,
} from "../../agents/auth-profiles/extension-ready.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import {
  parsePinnedModelOverride,
  resolveStoredSessionPinProfileId,
} from "../../agents/auth-profiles/payer-affinity.js";
import { pickedAccountOffAlone } from "../../agents/auth-profiles/picked-account-hold.js";
import { sessionAccountSource } from "../../agents/auth-profiles/place-session-account.js";
import {
  clearSessionAuthProfileOverride,
  isOverrideInActivePool,
} from "../../agents/auth-profiles/session-override.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { fixtureProviderPassesPoolFence } from "../../agents/fixture-pool-fence.js";
import { keylessPickRunsInDefaultPool } from "../../agents/keyless-pool-pick.js";
import { pinnedChoiceNeedsSignIn } from "../../agents/model-auth.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import {
  buildConfiguredModelCatalog,
  buildAllowedModelSet,
  type ModelAliasIndex,
  modelKey,
  modelRefFor,
  normalizeProviderId,
  resolveModelRefFromString,
  resolveReasoningDefault,
  readOperatorDisabledProviderIds,
  resolveRunPrimaryRefusal,
} from "../../agents/model-selection.js";
import { waitForProviderList } from "../../agents/providers/discovery-cache.js";
import {
  resolveActivePoolForContext,
  resolvedPoolOfRoute,
  sessionRowPoolInput,
  type ResolvedPoolRef,
} from "../../agents/routing/active-pool.js";
import { isOperatorModelPin } from "../../agents/routing/chosen-by.js";
import { logModelRouteDecision } from "../../agents/routing/decision-log.js";
import {
  isRoutingStoreAvailable,
  ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL,
} from "../../agents/routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_NAME,
  isPoolListFenced,
  readAccountPool,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../../agents/routing/pools-store.js";
import {
  isNamedAccountPinSource,
  isPendingRouterDropIfSingleStore,
  namedUserAccountPinOf,
  pendingRouterDropSessionPin,
  removedDirectAccountRecordIfSingleStore,
  removedDirectSessionPin,
} from "../../agents/routing/removed-account-refusal.js";
import type { RemovedAccount } from "../../agents/routing/removed-accounts.js";
import type { AutoPickOrigin, ResolvedRoute } from "../../agents/routing/router.js";
import { hasPickedSessionModelPin } from "../../agents/session-model-authority.js";
import { resolveAttemptThinking } from "../../agents/thinking-resolution.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { autoPinOrigin } from "../../sessions/auto-model-pin.js";
import { readModelInitiatedBy } from "../../sessions/model-initiated-by.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import {
  buildPoolFenceFallback,
  buildUnlistedAccountFallback,
  clearPoolFenceFallback,
  clearUnlistedAccountFallback,
  recordPoolFenceFallback,
} from "../../sessions/pin-drop-notice.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import { resolveThreadParentSessionKey } from "../../sessions/session-key-utils.js";
import { boundedLevenshteinDistance } from "../../utils/bounded-levenshtein.js";
import { stripTrailingProfileFromModelRef } from "../model-runtime.js";
import type { ThinkLevel } from "./directives.js";

export type ModelDirectiveSelection = {
  provider: string;
  model: string;
  isDefault: boolean;
  alias?: string;
};

type ModelCatalog = ModelCatalogEntry[];

type ModelSelectionState = {
  provider: string;
  /** Undefined when nothing names a model: no route (no provider connected) and no pin. */
  model: string | undefined;
  allowedModelKeys: Set<string>;
  allowedModelCatalog: ModelCatalog;
  resetModelOverride: boolean;
  resolveDefaultThinkingLevel: () => Promise<ThinkLevel>;
  /** Default reasoning level from model capability: "on" if model has reasoning, else "off". */
  resolveDefaultReasoningLevel: () => Promise<"on" | "off">;
  needsModelCatalog: boolean;
  /** The route the default model came from, for its per-entry thinking levels. */
  route?: ResolvedRoute;
  /** The run is on the chat's own pin (its own or a thread parent's), not on a route's row (T-15b94974f8f3). */
  pinned?: boolean;
  /** That pin is the operator's own pick (`isOperatorModelPin`): only then may a `<router>/<model>` use the router. */
  operatorPinned?: boolean;
  /** The run inherited a deliberate pick (`hasPickedSessionModelPin`) from a parent chat, not a promoted fallback. */
  inheritedPickedModel?: boolean;
  /** That pin is Auto's: how it came to it. */
  pinnedByAuto?: AutoPickOrigin;
  /** Optional hard payer-affinity profile ID carried on the stored pin or route primary. */
  pinnedProfileId?: string;
  /** Removed account pinned on this chat when the turn uses the chat's own selection. */
  removedDirectPin?: { profileId: string; record: RemovedAccount };
  /** Picked account on this chat that can't run: its extension is not installed, or can't be checked. */
  missingExtensionPin?: { profileId: string; credential: AuthProfileCredential };
  /** The account picked beside the parent chat's model, when this thread runs on that pick. */
  parentPickedAccountId?: string;
  /** The account written in the parent chat's model (`model@account`), when this thread runs on that model. */
  parentModelAccountId?: string;
  /**
   * The picked account, the chat's own or its parent's, that its router doesn't list right now, when only accounts that
   * are only when picked are left, or nothing names a model: the turn is refused with its reason.
   */
  waitingPickAlone?: string;
  /** The turn's model answers in place of a picked one that was passed over: the chat's effort level is that one's. */
  standsInForPick?: boolean;
  /** Refusal text when the pool store cannot be read and this chat's own selection needs a sign-in. */
  poolStoreUnavailableRefusal?: string;
};

function shouldLogModelSelectionTiming(): boolean {
  return process.env.PLAYER_ONE_DEBUG_INGRESS_TIMING === "1";
}

let modelCatalogRuntimePromise: Promise<typeof import("../../agents/model-catalog.runtime.js")> | undefined;
let sessionStoreRuntimePromise: Promise<typeof import("../../config/sessions/store.runtime.js")> | undefined;

function loadModelCatalogRuntime() {
  modelCatalogRuntimePromise ??= import("../../agents/model-catalog.runtime.js");
  return modelCatalogRuntimePromise;
}

function loadSessionStoreRuntime() {
  sessionStoreRuntimePromise ??= import("../../config/sessions/store.runtime.js");
  return sessionStoreRuntimePromise;
}

const FUZZY_VARIANT_TOKENS = ["lightning", "preview", "mini", "fast", "turbo", "lite", "beta", "small", "nano"];

export type StoredModelOverride = {
  provider?: string;
  model: string;
  authProfileOverride?: string;
  authProfileOverrideSource?: "auto" | "user";
  authProfileOverrideCompactionCount?: number;
  source: "session" | "parent";
  /** The pin is the operator's own pick on the entry it came from (`isOperatorModelPin`), not Auto's or an agent's. */
  operatorPick?: true;
  /** When `source === "parent"`, true only if the parent holds a deliberate pick (not a promoted fallback). */
  inheritedPickedModel?: true;
  /** Auto pinned it: how it came to it (`autoPinOrigin`). */
  autoPick?: AutoPickOrigin;
};

function resolveModelOverrideFromEntry(entry?: SessionEntry): {
  provider?: string;
  model: string;
  authProfileOverride?: string;
  authProfileOverrideSource?: "auto" | "user";
  authProfileOverrideCompactionCount?: number;
} | null {
  const model = entry?.modelOverride?.trim();
  if (!model) {
    return null;
  }
  const provider = entry?.providerOverride?.trim() || undefined;
  const authProfileOverride = entry?.authProfileOverride?.trim() || undefined;
  return {
    provider,
    model,
    ...(authProfileOverride
      ? {
          authProfileOverride,
          ...(entry?.authProfileOverrideSource ? { authProfileOverrideSource: entry.authProfileOverrideSource } : {}),
          ...(entry?.authProfileOverrideCompactionCount !== undefined
            ? { authProfileOverrideCompactionCount: entry.authProfileOverrideCompactionCount }
            : {}),
        }
      : {}),
  };
}

function resolveParentSessionKeyCandidate(params: { sessionKey?: string; parentSessionKey?: string }): string | null {
  const explicit = params.parentSessionKey?.trim();
  if (explicit && explicit !== params.sessionKey) {
    return explicit;
  }
  const derived = resolveThreadParentSessionKey(params.sessionKey);
  if (derived && derived !== params.sessionKey) {
    return derived;
  }
  return null;
}

/**
 * The pick this turn passes over because its router may have deleted the account: the chat's own, or the one a thread
 * takes from its parent. `model` is absent for a pick of an account alone, which a thread doesn't take.
 */
function waitingPickOf(params: {
  sessionEntry?: SessionEntry;
  storePath?: string;
  sessionKey?: string;
  parentSessionKey?: string;
}): { provider?: string; model?: string; entry: SessionEntry } | undefined {
  const waits = (entry: SessionEntry | undefined): boolean =>
    pendingRouterDropSessionPin(entry, (id) =>
      Boolean(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles[id]),
    ) !== undefined;
  const pickOf = (entry: SessionEntry) => ({
    provider: entry.providerOverride?.trim() || undefined,
    model: entry.modelOverride?.trim() || undefined,
    entry,
  });
  if (params.sessionEntry && waits(params.sessionEntry)) {
    return pickOf(params.sessionEntry);
  }
  const parentKey = params.sessionEntry?.modelOverride?.trim() ? null : resolveParentSessionKeyCandidate(params);
  if (!parentKey || !params.storePath) {
    return undefined;
  }
  const parentEntry = SessionStore.get(params.storePath, parentKey);
  return parentEntry?.modelOverride?.trim() && waits(parentEntry) ? pickOf(parentEntry) : undefined;
}

function resolvePoolFromSessionRow(params: { sessionEntry?: SessionEntry; sessionKey?: string; agentId?: string }): {
  poolId?: string;
  resolvedPool: ResolvedPoolRef;
} {
  const agentId =
    params.agentId?.trim() || (params.sessionKey ? resolveAgentIdFromSessionKey(params.sessionKey) : undefined);
  const projectId = params.sessionKey ? readSessionProjectId(params.sessionKey) : undefined;
  const resolved = resolveActivePoolForContext({
    // The reply's turn (web chat, a channel message, a heartbeat) about to pay from this row.
    ...sessionRowPoolInput(params.sessionEntry, params.sessionKey ? { sessionKey: params.sessionKey } : undefined),
    ...(agentId ? { agentId } : {}),
    ...(projectId ? { projectId } : {}),
  });
  return {
    poolId: resolved.source === "default" && !resolved.pool ? undefined : resolved.poolId,
    resolvedPool: {
      poolId: resolved.poolId,
      source: resolved.source,
      ...(resolved.storeUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
    },
  };
}

function resolveStoredModelOverrideInternal(params: {
  sessionEntry?: SessionEntry;
  storePath?: string;
  sessionKey?: string;
  parentSessionKey?: string;
  /** Without it a per-token pin is read as stored (no subscription preference). */
  cfg?: PlayerOneConfig;
  /** Active account pool ID so pin reconciliation evaluates availability within the pool. */
  poolId?: string;
  /** Internal-only already-resolved pool for this turn/run. */
  resolvedPool?: ResolvedPoolRef;
  agentId?: string;
  /** When false (e.g. heartbeat turns), reconcile on a copy without mutating or persisting the row. */
  persistRepin?: boolean;
}): StoredModelOverrideInternal | null {
  let effectivePoolId = params.poolId?.trim() || undefined;
  let resolvedPool = params.resolvedPool;
  if (!resolvedPool && !effectivePoolId && params.sessionEntry) {
    const fromRow = resolvePoolFromSessionRow({
      sessionEntry: params.sessionEntry,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
    });
    effectivePoolId = fromRow.poolId;
    resolvedPool = fromRow.resolvedPool;
  }
  // While its router's deletion of the picked account isn't confirmed, the turn moves and the saved pick stays.
  const maybeDeleted = (entry: SessionEntry | undefined): boolean =>
    pendingRouterDropSessionPin(entry, (id) =>
      Boolean(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles[id]),
    ) !== undefined;
  const passOverOwn = maybeDeleted(params.sessionEntry);
  const readOnlyReconcile = params.persistRepin === false || passOverOwn;
  const entryForReconcile =
    readOnlyReconcile && params.sessionEntry ? structuredClone(params.sessionEntry) : params.sessionEntry;
  // A pin on a superseded model moves to its successor before it is read, and
  // a pin on a per-token key to a subscription the operator's order puts first.
  const { supersededFrom } = reconcileSessionModelPinDetailed({
    entry: entryForReconcile,
    cfg: params.cfg,
    ...(readOnlyReconcile ? { persistRepin: false } : { storePath: params.storePath, sessionKey: params.sessionKey }),
    ...(passOverOwn ? { passOverWaitingPick: true } : {}),
    ...(effectivePoolId ? { poolId: effectivePoolId } : {}),
    ...(resolvedPool ? { resolvedPool } : {}),
  });
  const direct = resolveModelOverrideFromEntry(entryForReconcile);
  if (direct) {
    const autoPick = autoPinOrigin(params.sessionEntry);
    return {
      ...direct,
      ...(autoPick ? { autoPick } : {}),
      source: "session",
      ...(supersededFrom ? { supersededFrom } : {}),
      ...(isOperatorModelPin(entryForReconcile) ? { operatorPick: true } : {}),
    };
  }
  const parentKey = resolveParentSessionKeyCandidate({
    sessionKey: params.sessionKey,
    parentSessionKey: params.parentSessionKey,
  });
  // A chat with a pick of its own that is only passed over runs on the route, never on its parent's pick.
  if (!parentKey || !params.storePath || passOverOwn) {
    return null;
  }
  // Point-query the parent entry (O(1)) rather than materialising the whole store.
  const rawParentEntry = SessionStore.get(params.storePath, parentKey);
  const passOverParents = maybeDeleted(rawParentEntry);
  const readOnlyParent = params.persistRepin === false || passOverParents;
  // Always a copy, and no store path: the pick is judged here by this chat's pool, and what this chat may run says
  // nothing about its parent. Only the parent's own turn moves the parent's saved pick.
  const parentEntry = rawParentEntry ? structuredClone(rawParentEntry) : undefined;
  const { supersededFrom: parentFrom } = reconcileSessionModelPinDetailed({
    entry: parentEntry,
    cfg: params.cfg,
    ...(readOnlyParent ? { persistRepin: false } : { sessionKey: parentKey }),
    ...(passOverParents ? { passOverWaitingPick: true } : {}),
    ...(effectivePoolId ? { poolId: effectivePoolId } : {}),
    ...(resolvedPool ? { resolvedPool } : {}),
  });
  const parentOverride = resolveModelOverrideFromEntry(parentEntry);
  if (!parentOverride) {
    return null;
  }
  const autoPick = autoPinOrigin(parentEntry);
  return {
    ...parentOverride,
    ...(autoPick ? { autoPick: { ...autoPick, ofParent: true as const } } : {}),
    source: "parent",
    ...(parentFrom ? { supersededFrom: parentFrom } : {}),
    ...(isOperatorModelPin(parentEntry) ? { operatorPick: true } : {}),
    ...(hasPickedSessionModelPin(parentEntry) ? { inheritedPickedModel: true } : {}),
  };
}

export function resolveStoredModelOverride(params: {
  sessionEntry?: SessionEntry;
  storePath?: string;
  sessionKey?: string;
  parentSessionKey?: string;
  /** Without it a per-token pin is read as stored (no subscription preference). */
  cfg?: PlayerOneConfig;
  /** Active account pool ID so pin reconciliation evaluates availability within the pool. */
  poolId?: string;
}): StoredModelOverride | null {
  const resolved = resolveStoredModelOverrideInternal({
    sessionEntry: params.sessionEntry,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    parentSessionKey: params.parentSessionKey,
    cfg: params.cfg,
    poolId: params.poolId,
  });
  if (!resolved) {
    return null;
  }
  const { supersededFrom: _supersededFrom, ...publicOverride } = resolved;
  const strippedModel = stripTrailingProfileFromModelRef(publicOverride.model);
  if (!strippedModel) {
    return null;
  }
  return {
    ...publicOverride,
    model: strippedModel,
  };
}

type StoredModelOverrideInternal = StoredModelOverride & {
  /** The pin as stored, `provider/model`, when this read moved it off a superseded model. */
  supersededFrom?: string;
};

function scoreFuzzyMatch(params: {
  provider: string;
  model: string;
  fragment: string;
  aliasIndex: ModelAliasIndex;
  defaultProvider: string;
  defaultModel: string | undefined;
}): {
  score: number;
  isDefault: boolean;
  variantCount: number;
  variantMatchCount: number;
  modelLength: number;
  key: string;
} {
  const provider = normalizeProviderId(params.provider);
  const model = params.model;
  const fragment = params.fragment.trim().toLowerCase();
  const providerLower = provider.toLowerCase();
  const modelLower = model.toLowerCase();
  const haystack = `${providerLower}/${modelLower}`;
  const key = modelKey(provider, model);

  const scoreFragment = (value: string, weights: { exact: number; starts: number; includes: number }) => {
    if (!fragment) {
      return 0;
    }
    let score = 0;
    if (value === fragment) {
      score = Math.max(score, weights.exact);
    }
    if (value.startsWith(fragment)) {
      score = Math.max(score, weights.starts);
    }
    if (value.includes(fragment)) {
      score = Math.max(score, weights.includes);
    }
    return score;
  };

  let score = 0;
  score += scoreFragment(haystack, { exact: 220, starts: 140, includes: 110 });
  score += scoreFragment(providerLower, {
    exact: 180,
    starts: 120,
    includes: 90,
  });
  score += scoreFragment(modelLower, {
    exact: 160,
    starts: 110,
    includes: 80,
  });

  // Best-effort typo tolerance for common near-misses like "claud" vs "claude".
  // Bounded to keep this cheap across large model sets.
  const distModel = boundedLevenshteinDistance(fragment, modelLower, 3);
  if (distModel != null) {
    score += (3 - distModel) * 70;
  }

  const aliases = params.aliasIndex.byKey.get(key) ?? [];
  for (const alias of aliases) {
    score += scoreFragment(alias.toLowerCase(), {
      exact: 140,
      starts: 90,
      includes: 60,
    });
  }

  if (modelLower.startsWith(providerLower)) {
    score += 30;
  }

  const fragmentVariants = FUZZY_VARIANT_TOKENS.filter((token) => fragment.includes(token));
  const modelVariants = FUZZY_VARIANT_TOKENS.filter((token) => modelLower.includes(token));
  const variantMatchCount = fragmentVariants.filter((token) => modelLower.includes(token)).length;
  const variantCount = modelVariants.length;
  if (fragmentVariants.length === 0 && variantCount > 0) {
    score -= variantCount * 30;
  } else if (fragmentVariants.length > 0) {
    if (variantMatchCount > 0) {
      score += variantMatchCount * 40;
    }
    if (variantMatchCount === 0) {
      score -= 20;
    }
  }

  const defaultProvider = normalizeProviderId(params.defaultProvider);
  const isDefault = provider === defaultProvider && model === params.defaultModel;
  if (isDefault) {
    score += 20;
  }

  return {
    score,
    isDefault,
    variantCount,
    variantMatchCount,
    modelLength: modelLower.length,
    key,
  };
}

export async function createModelSelectionState(params: {
  cfg: PlayerOneConfig;
  agentId?: string;
  agentCfg: NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]> | undefined;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  parentSessionKey?: string;
  storePath?: string;
  defaultProvider: string;
  /** The route's model; undefined when the route names none. */
  defaultModel: string | undefined;
  provider: string;
  model: string | undefined;
  hasModelDirective: boolean;
  /** True when heartbeat.model was explicitly resolved for this run.
   *  In that case, skip session-stored overrides so the heartbeat selection wins. */
  hasResolvedSentryModelOverride?: boolean;
  /** True when this turn is a heartbeat/sentry run; heartbeats never clear the chat's pinned account. */
  isSentry?: boolean;
  /** The model handed in is the one the operator set for this channel. */
  channelModelApplied?: true;
  /** The route `provider`/`model` came from (directive-handling.defaults.ts), for its per-entry thinking levels. */
  route?: ResolvedRoute;
  /**
   * The message is a side question (`/btw`): the account saved for the chat isn't checked or cleared for its own sake.
   * It still goes together with a picked model that is refused or moved to another.
   */
  sideQuestion?: boolean;
}): Promise<ModelSelectionState> {
  const timingEnabled = shouldLogModelSelectionTiming();
  const startMs = timingEnabled ? Date.now() : 0;
  const logStage = (stage: string, extra?: string) => {
    if (!timingEnabled) {
      return;
    }
    const suffix = extra ? ` ${extra}` : "";
    console.log(
      `[model-selection] session=${params.sessionKey ?? "(no-session)"} stage=${stage} elapsedMs=${Date.now() - startMs}${suffix}`,
    );
  };
  const {
    cfg,
    agentCfg,
    sessionEntry,
    sessionStore,
    sessionKey,
    parentSessionKey,
    storePath,
    defaultProvider,
    defaultModel,
  } = params;

  let provider = params.provider;
  let model = params.model;

  const poolState = params.route
    ? { poolId: params.route.poolId, resolvedPool: resolvedPoolOfRoute(params.route) }
    : sessionEntry
      ? resolvePoolFromSessionRow({ sessionEntry, sessionKey, agentId: params.agentId })
      : { poolId: undefined, resolvedPool: undefined };
  const activePoolId = poolState.poolId;
  const skipStoredOverride = params.hasResolvedSentryModelOverride === true;
  const isHeartbeatTurn = skipStoredOverride || params.isSentry === true;
  const hasAllowlist = agentCfg?.models && Object.keys(agentCfg.models).length > 0;
  const initialStoredOverride = resolveStoredModelOverrideInternal({
    sessionEntry,
    storePath,
    sessionKey,
    parentSessionKey,
    cfg,
    agentId: params.agentId,
    ...(activePoolId ? { poolId: activePoolId } : {}),
    ...(poolState.resolvedPool ? { resolvedPool: poolState.resolvedPool } : {}),
    ...(isHeartbeatTurn ? { persistRepin: false } : {}),
  });
  const hasStoredOverride = Boolean(initialStoredOverride);
  const configuredModelCatalog = buildConfiguredModelCatalog({ cfg });
  // A stored pin is checked against the full catalogue, as the agent RPC checks
  // it (commands/agent.ts). The configured list alone holds only config's rows
  // and a few curated providers, so chat.send cleared a pin on any other
  // catalogue model the moment config carried an allowlist, and the turn ran
  // on the default instead (#815).
  const needsModelCatalog = params.hasModelDirective || hasStoredOverride;

  let allowedModelKeys = new Set<string>();
  let allowedModelCatalog: ModelCatalog = configuredModelCatalog;
  let modelCatalog: ModelCatalog | null = null;
  let resetModelOverride = false;
  // No allowlist admits any model, as buildAllowedModelSet says.
  let allowAnyModel = !hasAllowlist;

  if (needsModelCatalog) {
    // The pin is checked against the catalogue, which reads the pinned provider's list: that first.
    await waitForProviderList(initialStoredOverride?.provider?.trim() || params.provider);
    modelCatalog = await (await loadModelCatalogRuntime()).loadModelCatalog({ config: cfg });
    logStage("catalog-loaded", `entries=${modelCatalog.length}`);
    const allowed = buildAllowedModelSet({
      cfg,
      catalog: modelCatalog,
      defaultProvider,
      defaultModel,
      agentId: params.agentId,
    });
    allowedModelCatalog = allowed.allowedCatalog;
    allowedModelKeys = allowed.allowedKeys;
    allowAnyModel = allowed.allowAny;
    logStage("allowlist-built", `allowed=${allowedModelCatalog.length} keys=${allowedModelKeys.size}`);
  } else if (hasAllowlist) {
    const allowed = buildAllowedModelSet({
      cfg,
      catalog: configuredModelCatalog,
      defaultProvider,
      defaultModel,
      agentId: params.agentId,
    });
    allowedModelCatalog = allowed.allowedCatalog;
    allowedModelKeys = allowed.allowedKeys;
    allowAnyModel = allowed.allowAny;
    logStage("configured-allowlist-built", `allowed=${allowedModelCatalog.length} keys=${allowedModelKeys.size}`);
  } else if (configuredModelCatalog.length > 0) {
    logStage("configured-catalog-ready", `entries=${configuredModelCatalog.length}`);
  }

  // The one admission question for a pin, the agent RPC's (resolveRunPrimaryRefusal):
  // the allowlist, its CLI-provider carve-out, and any model when there is no
  // allowlist. A pin on a switched-off provider stays the turn's and the chat's:
  // the walk goes round it with the card (`agents/provider-off.ts`), so it is
  // never cleared because its models left the catalogue with the provider. An
  // ignored model is not asked about here: this path has no pre-dispatch notice.
  const switchedOffProviders = readOperatorDisabledProviderIds();
  const pinRefusal = (ref: { provider: string; model: string }) => {
    const key = modelKey(ref.provider, ref.model);
    return resolveRunPrimaryRefusal({
      cfg,
      provider: ref.provider,
      model: ref.model,
      disabledProviders: switchedOffProviders,
      allowAny: allowAnyModel,
      allowedKeys: allowedModelKeys,
      inCatalog: modelCatalog?.some((entry) => modelKey(entry.provider, entry.id) === key) ?? false,
    });
  };
  const pinIsAdmitted = (ref: { provider: string; model: string }): boolean =>
    [null, "provider_switched_off"].includes(pinRefusal(ref));

  const poolRefused = params.route?.source === "none" && params.route.poolRefused === true;
  const poolStoreUnreadable = Boolean(
    params.route?.poolStoreUnavailableFenced ||
    poolState.resolvedPool?.storeUnavailableFenced ||
    (isPoolListFenced(activePoolId) && !isRoutingStoreAvailable()),
  );
  // Keep two facts apart: whether the row holds a removed account pin or a missing-extension pin (always
  // computed, blocks every automatic erase including allowlist cleanup during
  // sentry.model runs or bare /model), vs whether this turn uses that pin.
  let rowRemovedDirectPin: { profileId: string; record: RemovedAccount } | undefined;
  let rowMissingExtPin: { profileId: string; credential: AuthProfileCredential } | undefined;
  let rowProtectedExtPin: { profileId: string; credential: AuthProfileCredential } | undefined;
  let rowPendingRouterDrop: string | undefined;
  if (sessionEntry?.authProfileOverride?.trim() || sessionEntry?.modelOverride?.trim()) {
    const { ensureAuthProfileStore } = await import("../../agents/auth-profiles.runtime.js");
    const pinCheckStore = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    rowRemovedDirectPin = removedDirectSessionPin(sessionEntry, (id) => Boolean(pinCheckStore.profiles[id]));
    // An account an agent named that only a person may pick gives way below, so it stops nothing here.
    const missingExt = pinnedAccountMissingExtension(
      withoutAgentNamedAccount(sessionEntry, () => pinCheckStore, { cfg, poolId: activePoolId }),
      pinCheckStore,
    );
    if (missingExt && isOverrideInActivePool(missingExt.profileId, activePoolId)) {
      rowMissingExtPin = missingExt;
    }
    const protectedExt = pinnedAccountExtensionNotConfirmedInstalled(sessionEntry, pinCheckStore);
    if (protectedExt && isOverrideInActivePool(protectedExt.profileId, activePoolId)) {
      rowProtectedExtPin = protectedExt;
    }
    rowPendingRouterDrop = pendingRouterDropSessionPin(sessionEntry, (id) => Boolean(pinCheckStore.profiles[id]));
  }
  const sessionRemovedDirectPin = !skipStoredOverride && !params.hasModelDirective ? rowRemovedDirectPin : undefined;
  const sessionMissingExtPin = !skipStoredOverride && !params.hasModelDirective ? rowMissingExtPin : undefined;

  if (
    sessionEntry &&
    sessionStore &&
    sessionKey &&
    hasStoredOverride &&
    !rowRemovedDirectPin &&
    !rowPendingRouterDrop &&
    !rowProtectedExtPin &&
    !poolRefused &&
    !poolStoreUnreadable &&
    !isHeartbeatTurn
  ) {
    const overrideProvider = sessionEntry.providerOverride?.trim() || defaultProvider;
    const rawOverrideModel = sessionEntry.modelOverride?.trim();
    const overrideModel = rawOverrideModel ? parsePinnedModelOverride(rawOverrideModel).model : undefined;
    // A pin with no provider, and no route default to read it against, is read
    // through the catalogue; one that names no single model is left alone here.
    const normalizedOverride = overrideModel ? modelRefFor(overrideProvider, overrideModel, cfg) : null;
    // A pin to Player One AI while no plan holds it is passed over and KEPT (A-1201-11): it serves again when the
    // plan comes back. Any other refused pin is cleared, as before.
    const refusal = normalizedOverride ? pinRefusal(normalizedOverride) : null;
    if (normalizedOverride && refusal !== "plan_model_gone" && refusal !== "plan_hides_model") {
      if (refusal !== null && refusal !== "provider_switched_off") {
        const { updated } = applyModelOverrideToSessionEntry({
          entry: sessionEntry,
          selection: defaultModel
            ? { provider: defaultProvider, model: defaultModel, isDefault: true }
            : { isDefault: true },
        });
        if (updated) {
          sessionStore[sessionKey] = sessionEntry;
          if (storePath) {
            // Point write via the runtime seam (avoids a static cycle). Preserve
            // loadedTools/loadedSkills: this is a model-switch snapshot, not a reset.
            const { upsertSessionStoreEntry } = await loadSessionStoreRuntime();
            await upsertSessionStoreEntry({
              storePath,
              sessionKey,
              entry: sessionEntry,
              preserveLoadState: true,
            });
          }
        }
        resetModelOverride = updated;
      }
    }
  }

  const storedOverride = skipStoredOverride
    ? undefined
    : resolveStoredModelOverrideInternal({
        sessionEntry,
        storePath,
        sessionKey,
        parentSessionKey,
        cfg,
        agentId: params.agentId,
        ...(activePoolId ? { poolId: activePoolId } : {}),
        ...(poolState.resolvedPool ? { resolvedPool: poolState.resolvedPool } : {}),
        ...(isHeartbeatTurn ? { persistRepin: false } : {}),
      });
  const waitingPick = skipStoredOverride
    ? undefined
    : waitingPickOf({ sessionEntry, storePath, sessionKey, parentSessionKey });
  // Skip stored session model override only when an explicit heartbeat.model
  // was resolved. Heartbeat runs without heartbeat.model should still inherit
  // the regular session/parent model override behavior.
  let pinRan = false;
  let operatorPinRan = false;
  let inheritedPickedPinRan = false;
  let pinnedByAuto: AutoPickOrigin | undefined;
  let pinnedProfileId: string | undefined;
  let poolStoreUnavailableRefusal: string | undefined;
  let passedOverPick: ReturnType<typeof modelRefFor> = null;
  let storedRemovedDirectPin = sessionRemovedDirectPin;
  let storedMissingExtPin = sessionMissingExtPin;
  if (storedOverride?.model && !skipStoredOverride) {
    const parsedStored = parsePinnedModelOverride(storedOverride.model);
    const normalizedStoredOverride = parsedStored.model
      ? modelRefFor(storedOverride.provider || defaultProvider, parsedStored.model, cfg)
      : null;
    if ((!storedRemovedDirectPin || !storedMissingExtPin) && !params.hasModelDirective) {
      const { ensureAuthProfileStore } = await import("../../agents/auth-profiles.runtime.js");
      const overrideStore = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const storedPinEntry = {
        modelOverride: storedOverride.model,
        authProfileOverride: storedOverride.authProfileOverride,
        authProfileOverrideSource: storedOverride.authProfileOverrideSource,
        authProfileOverrideCompactionCount: storedOverride.authProfileOverrideCompactionCount,
      };
      if (!storedRemovedDirectPin) {
        storedRemovedDirectPin = removedDirectSessionPin(storedPinEntry, (id) => Boolean(overrideStore.profiles[id]));
      }
      if (!storedMissingExtPin) {
        const missingExt = pinnedAccountMissingExtension(storedPinEntry, overrideStore);
        if (missingExt && isOverrideInActivePool(missingExt.profileId, activePoolId)) {
          storedMissingExtPin = missingExt;
        }
      }
    }
    let storedPinOutsideHardPool = false;
    let storedPinNeedsSignIn = false;
    if (
      normalizedStoredOverride &&
      isPoolListFenced(activePoolId) &&
      !fixtureProviderPassesPoolFence(normalizedStoredOverride.provider, cfg)
    ) {
      const { ensureAuthProfileStore } = await import("../../agents/auth-profiles.runtime.js");
      const poolStore = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const storedProfilePin = resolveStoredSessionPinProfileId({
        modelOverride: storedOverride.model,
        authProfileOverride: storedOverride.authProfileOverride,
        authProfileOverrideSource: storedOverride.authProfileOverrideSource,
        store: poolStore,
      });
      storedPinNeedsSignIn = pinnedChoiceNeedsSignIn({
        provider: normalizedStoredOverride.provider,
        ...(storedProfilePin ? { profileId: storedProfilePin } : {}),
        store: poolStore,
        cfg,
      });
      const pinUse = storedPinOrderUse(
        poolStore,
        normalizedStoredOverride.provider,
        storedOverride.operatorPick === true,
      );
      storedPinOutsideHardPool =
        !storedRemovedDirectPin &&
        !storedMissingExtPin &&
        !(poolStoreUnreadable && !storedPinNeedsSignIn) &&
        // Its picked account is in the pool and switched off, with no other to ask: the model is refused for that.
        !pickedAccountOffAlone({ ...storedOverride, modelOverride: storedOverride.model }, poolStore, {
          cfg,
          provider: normalizedStoredOverride.provider,
          modelId: normalizedStoredOverride.model,
          ...(activePoolId ? { poolId: activePoolId } : {}),
        }) &&
        !keylessPickRunsInDefaultPool({
          cfg,
          store: poolStore,
          provider: normalizedStoredOverride.provider,
          model: normalizedStoredOverride.model,
          poolId: activePoolId,
          pick: { ...storedOverride, modelOverride: storedOverride.model },
        }) &&
        resolveAuthProfileOrder({
          keepSwitchedOffRouters: true,
          cfg,
          store: poolStore,
          provider: normalizedStoredOverride.provider,
          modelId: normalizedStoredOverride.model,
          poolId: activePoolId,
          routableFor: "chat",
          ...(pinUse ? { use: pinUse } : {}),
          ...(storedOverride.authProfileOverride && storedOverride.authProfileOverrideSource === "user"
            ? { named: [storedOverride.authProfileOverride] }
            : {}),
        }).length === 0;
    }
    if (poolStoreUnreadable && !params.hasModelDirective && normalizedStoredOverride && storedPinNeedsSignIn) {
      poolStoreUnavailableRefusal = ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
    } else if (
      normalizedStoredOverride &&
      (pinIsAdmitted(normalizedStoredOverride) || Boolean(storedRemovedDirectPin) || Boolean(storedMissingExtPin)) &&
      !storedPinOutsideHardPool
    ) {
      provider = normalizedStoredOverride.provider;
      model = normalizedStoredOverride.model;
      pinRan = true;
      operatorPinRan = storedOverride.operatorPick === true;
      inheritedPickedPinRan = storedOverride.inheritedPickedModel === true;
      pinnedByAuto = storedOverride.autoPick;
      const { ensureAuthProfileStore: pinStore } = await import("../../agents/auth-profiles.runtime.js");
      pinnedProfileId = resolveStoredSessionPinProfileId({
        modelOverride: storedOverride.model,
        authProfileOverride: storedOverride.authProfileOverride,
        authProfileOverrideSource: storedOverride.authProfileOverrideSource,
        store: pinStore(undefined, { allowKeychainPrompt: false }),
      });
      if (!poolStoreUnreadable && !waitingPick) {
        await clearPoolFenceFallback({ entry: sessionEntry, storePath, sessionKey });
      }
    } else if (
      normalizedStoredOverride &&
      storedPinOutsideHardPool &&
      // When the turn stops because its pool cannot be used, there is no switch to record; an earlier record stays as it is.
      !poolRefused &&
      !poolStoreUnreadable &&
      activePoolId !== UNREADABLE_ACCOUNT_POOL_ID &&
      pinIsAdmitted(normalizedStoredOverride) &&
      model
    ) {
      if (provider === normalizedStoredOverride.provider && model === normalizedStoredOverride.model) {
        // The route runs the picked model itself (a local one has no stored account to find): nothing was switched.
        if (!waitingPick) {
          await clearPoolFenceFallback({ entry: sessionEntry, storePath, sessionKey });
        }
      } else {
        // The pin stays stored and the turn runs on the route; the chat is told (web badge, one channel line).
        passedOverPick = normalizedStoredOverride;
        await recordPoolFenceFallback({
          entry: sessionEntry,
          storePath,
          sessionKey,
          fallback: buildPoolFenceFallback({
            pinned: normalizedStoredOverride,
            route: { provider, model },
            poolName:
              params.route?.poolName?.trim() ||
              (activePoolId ? readAccountPool(activePoolId)?.name?.trim() : undefined) ||
              DEFAULT_ACCOUNT_POOL_NAME,
          }),
        });
      }
    }
  }
  if (
    !poolStoreUnavailableRefusal &&
    poolStoreUnreadable &&
    !skipStoredOverride &&
    !params.hasModelDirective &&
    sessionEntry?.authProfileOverride?.trim() &&
    isNamedAccountPinSource(sessionAccountSource(sessionEntry))
  ) {
    const { ensureAuthProfileStore } = await import("../../agents/auth-profiles.runtime.js");
    const pinCheckStore = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    if (
      pinnedChoiceNeedsSignIn({
        profileId: sessionEntry.authProfileOverride.trim(),
        store: pinCheckStore,
        cfg,
      })
    ) {
      poolStoreUnavailableRefusal = ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
    }
  }

  if (waitingPick && model && !isHeartbeatTurn && !params.hasModelDirective && !poolRefused) {
    const pinned = waitingPick.model
      ? modelRefFor(waitingPick.provider || defaultProvider, parsePinnedModelOverride(waitingPick.model).model, cfg)
      : null;
    passedOverPick = pinned;
    await recordPoolFenceFallback({
      entry: sessionEntry,
      storePath,
      sessionKey,
      fallback: buildUnlistedAccountFallback({ ...(pinned ? { pinned } : {}), route: { provider, model } }),
    });
  } else if (!waitingPick && !isHeartbeatTurn && !params.hasModelDirective && !poolStoreUnreadable) {
    await clearUnlistedAccountFallback({ entry: sessionEntry, storePath, sessionKey });
  }

  const routeNamesAccount = Boolean(
    params.route?.primaryProfileId &&
    params.route.primary.provider === provider &&
    params.route.primary.model === model,
  );
  const waitingPickRefusal = (): string | undefined => {
    if (!waitingPick || params.hasModelDirective || routeNamesAccount) {
      return undefined;
    }
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    return model
      ? pickedAccountOffAlone(waitingPick.entry, store, {
          cfg,
          provider,
          modelId: model,
          ...(activePoolId ? { poolId: activePoolId } : {}),
        })
      : pendingRouterDropSessionPin(waitingPick.entry, (id) => Boolean(store.profiles[id]));
  };
  const waitingPickAlone = waitingPickRefusal();

  const parentPickedAccountId =
    pinRan && storedOverride?.source === "parent"
      ? namedUserAccountPinOf({ ...storedOverride, modelOverride: storedOverride.model })
      : undefined;
  const parentModelAccountId =
    pinRan && storedOverride?.source === "parent"
      ? parsePinnedModelOverride(storedOverride.model).profileId
      : undefined;
  const removedDirectPin = !skipStoredOverride && !params.hasModelDirective ? storedRemovedDirectPin : undefined;
  const missingExtensionPin = !skipStoredOverride && !params.hasModelDirective ? storedMissingExtPin : undefined;
  // The account belongs to the route's own model: a channel's or heartbeats' own model isn't held to it.
  if (
    !pinRan &&
    !removedDirectPin &&
    params.route?.primaryProfileId &&
    params.route.primary.provider === provider &&
    params.route.primary.model === model
  ) {
    pinnedProfileId = params.route.primaryProfileId;
  }

  // A turn stopped because its pool cannot be used, or a heartbeat with its own model, leaves the chat's chosen account alone.
  if (
    sessionEntry &&
    sessionStore &&
    sessionKey &&
    sessionEntry.authProfileOverride &&
    params.sideQuestion !== true &&
    !poolRefused &&
    !poolStoreUnreadable &&
    !skipStoredOverride &&
    activePoolId !== UNREADABLE_ACCOUNT_POOL_ID
  ) {
    const { ensureAuthProfileStore } = await import("../../agents/auth-profiles.runtime.js");
    const store = ensureAuthProfileStore(undefined, {
      allowKeychainPrompt: false,
    });
    logStage("auth-profile-store-loaded", `profiles=${Object.keys(store.profiles).length}`);
    const authProfileId = sessionEntry.authProfileOverride;
    const profile = store.profiles[authProfileId];
    const providerKey = normalizeProviderId(provider);
    const isRemovedDirectUserPin =
      !profile &&
      isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
      (Boolean(removedDirectAccountRecordIfSingleStore(authProfileId, (id) => Boolean(store.profiles[id]))) ||
        isPendingRouterDropIfSingleStore(authProfileId, (id) => Boolean(store.profiles[id])));
    const isProtectedExtUserPin =
      Boolean(profile) &&
      isNamedAccountPinSource(sessionAccountSource(sessionEntry)) &&
      isCredentialExtensionNotConfirmedInstalled(profile) &&
      isOverrideInActivePool(authProfileId, activePoolId);
    const isProtectedHeartbeatUserPin = isHeartbeatTurn && isNamedAccountPinSource(sessionAccountSource(sessionEntry));
    const isOffUserPin =
      pickedAccountOffAlone(sessionEntry, store, {
        cfg,
        provider,
        modelId: model,
        ...(activePoolId ? { poolId: activePoolId } : {}),
      }) === authProfileId;
    if (!isRemovedDirectUserPin && !isProtectedExtUserPin && !isProtectedHeartbeatUserPin && !isOffUserPin) {
      const outsideHardPool =
        Boolean(profile && normalizeProviderId(profile.provider) === providerKey && isPoolListFenced(activePoolId)) &&
        !resolveAuthProfileOrder({
          keepSwitchedOffRouters: true,
          cfg,
          store,
          provider,
          ...(model ? { modelId: model } : {}),
          poolId: activePoolId,
          routableFor: "chat",
          ...(sessionEntry.authProfileOverrideSource === "user" ? { named: [authProfileId] } : {}),
        }).includes(authProfileId);
      if (!profile || normalizeProviderId(profile.provider) !== providerKey || outsideHardPool) {
        await clearSessionAuthProfileOverride({
          sessionEntry,
          sessionStore,
          sessionKey,
          storePath,
          store,
          model: { provider, ...(model ? { modelId: model } : {}) },
        });
      }
    }
  }

  let defaultThinkingLevel: ThinkLevel | undefined;
  const resolveDefaultThinkingLevel = async () => {
    if (defaultThinkingLevel) {
      return defaultThinkingLevel;
    }
    if (!model) {
      // No model to read a ladder from; this turn will not dispatch.
      defaultThinkingLevel = "off";
      return defaultThinkingLevel;
    }
    const modelForThinking = model;
    let catalogForThinking = modelCatalog ?? allowedModelCatalog;
    if (!catalogForThinking || catalogForThinking.length === 0) {
      await waitForProviderList(provider);
      modelCatalog = await (await loadModelCatalogRuntime()).loadModelCatalog({ config: cfg });
      logStage("catalog-loaded-for-thinking", `entries=${modelCatalog.length}`);
      catalogForThinking = modelCatalog;
    }
    // The one ladder (agents/thinking-resolution.ts) with no session input:
    // the chain entry's level for this model, then the per-agent default (its
    // ruled slot, below the entry and above the per-model default), then the
    // Effort tab defaults, then the catalogue.
    defaultThinkingLevel = resolveAttemptThinking({
      cfg,
      provider,
      model: modelForThinking,
      catalog: catalogForThinking,
      route: params.route,
      agentId: params.agentId,
      // The route's own answer for its first entry, when nothing else named this turn's model.
      startsOnStandIn:
        !pinRan &&
        !params.channelModelApplied &&
        params.hasResolvedSentryModelOverride !== true &&
        params.route?.primaryStandsInFor !== undefined &&
        params.route.primary.provider === provider &&
        params.route.primary.model === modelForThinking,
    }).level;
    return defaultThinkingLevel;
  };

  const resolveDefaultReasoningLevel = async (): Promise<"on" | "off"> => {
    if (!model) {
      return "off";
    }
    const modelForReasoning = model;
    let catalogForReasoning = modelCatalog ?? allowedModelCatalog;
    if (!catalogForReasoning || catalogForReasoning.length === 0) {
      await waitForProviderList(provider);
      modelCatalog = await (await loadModelCatalogRuntime()).loadModelCatalog({ config: cfg });
      logStage("catalog-loaded-for-reasoning", `entries=${modelCatalog.length}`);
      catalogForReasoning = modelCatalog;
    }
    return resolveReasoningDefault({
      provider,
      model: modelForReasoning,
      catalog: catalogForReasoning,
    });
  };

  // One line for the model this turn starts on and what decided it
  // (agents/routing/decision-log.ts), before any inline /model directive: the
  // chat's pin, the heartbeat's model, a channel's override, or the route.
  logModelRouteDecision({
    path: "channel",
    ...(sessionKey ? { session: sessionKey } : {}),
    ...(params.agentId ? { agent: params.agentId } : {}),
    model: model ? { provider, model } : undefined,
    by: pinRan
      ? "pin"
      : params.hasResolvedSentryModelOverride === true
        ? "heartbeat"
        : params.provider !== defaultProvider || params.model !== defaultModel
          ? "channel-override"
          : "route",
    ...(pinRan ? { pinBy: readModelInitiatedBy(sessionEntry?.modelInitiatedBy) ?? "you" } : {}),
    // The first read above is the one that moves a superseded pin; the second sees it already moved.
    ...(pinRan && initialStoredOverride?.supersededFrom ? { pinFrom: initialStoredOverride.supersededFrom } : {}),
    ...(params.route ? { route: params.route } : {}),
    ...(sessionEntry?.authProfileOverride ? { account: sessionEntry.authProfileOverride } : {}),
  });

  return {
    provider,
    model,
    allowedModelKeys,
    allowedModelCatalog,
    resetModelOverride,
    resolveDefaultThinkingLevel,
    resolveDefaultReasoningLevel,
    needsModelCatalog,
    route: params.route,
    ...(pinRan ? { pinned: true } : {}),
    ...(operatorPinRan ? { operatorPinned: true } : {}),
    ...(inheritedPickedPinRan ? { inheritedPickedModel: true } : {}),
    ...(pinnedByAuto ? { pinnedByAuto } : {}),
    ...(pinnedProfileId ? { pinnedProfileId } : {}),
    ...(removedDirectPin ? { removedDirectPin } : {}),
    ...(missingExtensionPin ? { missingExtensionPin } : {}),
    ...(parentPickedAccountId ? { parentPickedAccountId } : {}),
    ...(parentModelAccountId ? { parentModelAccountId } : {}),
    ...(waitingPickAlone ? { waitingPickAlone } : {}),
    ...(passedOverPick &&
    model &&
    !params.hasModelDirective &&
    modelKey(passedOverPick.provider, passedOverPick.model) !== modelKey(provider, model)
      ? { standsInForPick: true }
      : {}),
    ...(poolStoreUnavailableRefusal ? { poolStoreUnavailableRefusal } : {}),
  };
}

export function resolveModelDirectiveSelection(params: {
  raw: string;
  defaultProvider: string;
  /** The route's model; undefined when the route names none, and then no selection is the default. */
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  allowedModelKeys: Set<string>;
}): { selection?: ModelDirectiveSelection; error?: string } {
  const { raw, defaultProvider, defaultModel, aliasIndex, allowedModelKeys } = params;

  const rawTrimmed = raw.trim();
  const rawLower = rawTrimmed.toLowerCase();

  const pickAliasForKey = (provider: string, model: string): string | undefined =>
    aliasIndex.byKey.get(modelKey(provider, model))?.[0];

  const buildSelection = (provider: string, model: string): ModelDirectiveSelection => {
    const alias = pickAliasForKey(provider, model);
    return {
      provider,
      model,
      isDefault: provider === defaultProvider && model === defaultModel,
      ...(alias ? { alias } : undefined),
    };
  };

  const resolveFuzzy = (params: {
    provider?: string;
    fragment: string;
  }): { selection?: ModelDirectiveSelection; error?: string } => {
    const fragment = params.fragment.trim().toLowerCase();
    if (!fragment) {
      return {};
    }

    const providerFilter = params.provider ? normalizeProviderId(params.provider) : undefined;

    const candidates: Array<{ provider: string; model: string }> = [];
    for (const key of allowedModelKeys) {
      const slash = key.indexOf("/");
      if (slash <= 0) {
        continue;
      }
      const provider = normalizeProviderId(key.slice(0, slash));
      const model = key.slice(slash + 1);
      if (providerFilter && provider !== providerFilter) {
        continue;
      }
      candidates.push({ provider, model });
    }

    // Also allow partial alias matches when the user didn't specify a provider.
    if (!params.provider) {
      const aliasMatches: Array<{ provider: string; model: string }> = [];
      for (const [aliasKey, entry] of aliasIndex.byAlias.entries()) {
        if (!aliasKey.includes(fragment)) {
          continue;
        }
        aliasMatches.push({
          provider: entry.ref.provider,
          model: entry.ref.model,
        });
      }
      for (const match of aliasMatches) {
        const key = modelKey(match.provider, match.model);
        if (!allowedModelKeys.has(key)) {
          continue;
        }
        if (!candidates.some((c) => c.provider === match.provider && c.model === match.model)) {
          candidates.push(match);
        }
      }
    }

    if (candidates.length === 0) {
      return {};
    }

    const scored = candidates
      .map((candidate) => {
        const details = scoreFuzzyMatch({
          provider: candidate.provider,
          model: candidate.model,
          fragment,
          aliasIndex,
          defaultProvider,
          defaultModel,
        });
        return Object.assign({ candidate }, details);
      })
      .toSorted((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        if (a.isDefault !== b.isDefault) {
          return a.isDefault ? -1 : 1;
        }
        if (a.variantMatchCount !== b.variantMatchCount) {
          return b.variantMatchCount - a.variantMatchCount;
        }
        if (a.variantCount !== b.variantCount) {
          return a.variantCount - b.variantCount;
        }
        if (a.modelLength !== b.modelLength) {
          return a.modelLength - b.modelLength;
        }
        return a.key.localeCompare(b.key);
      });

    const bestScored = scored[0];
    const best = bestScored?.candidate;
    if (!best || !bestScored) {
      return {};
    }

    const minScore = providerFilter ? 90 : 120;
    if (bestScored.score < minScore) {
      return {};
    }

    return { selection: buildSelection(best.provider, best.model) };
  };

  const resolved = resolveModelRefFromString({
    raw: rawTrimmed,
    defaultProvider,
    aliasIndex,
  });

  if (!resolved) {
    const fuzzy = resolveFuzzy({ fragment: rawTrimmed });
    if (fuzzy.selection || fuzzy.error) {
      return fuzzy;
    }
    return {
      error: `Unrecognized model "${rawTrimmed}". Use \`/models\` to list providers, or \`/models <provider>\` to list models.`,
    };
  }

  const resolvedKey = modelKey(resolved.ref.provider, resolved.ref.model);
  if (allowedModelKeys.size === 0 || allowedModelKeys.has(resolvedKey)) {
    return {
      selection: {
        provider: resolved.ref.provider,
        model: resolved.ref.model,
        isDefault: resolved.ref.provider === defaultProvider && resolved.ref.model === defaultModel,
        alias: resolved.alias,
      },
    };
  }

  // If the user specified a provider/model but the exact model isn't allowed,
  // attempt a fuzzy match within that provider.
  if (rawLower.includes("/")) {
    const slash = rawTrimmed.indexOf("/");
    const provider = normalizeProviderId(rawTrimmed.slice(0, slash).trim());
    const fragment = rawTrimmed.slice(slash + 1).trim();
    const fuzzy = resolveFuzzy({ provider, fragment });
    if (fuzzy.selection || fuzzy.error) {
      return fuzzy;
    }
  }

  // Otherwise, try fuzzy matching across allowlisted models.
  const fuzzy = resolveFuzzy({ fragment: rawTrimmed });
  if (fuzzy.selection || fuzzy.error) {
    return fuzzy;
  }

  return {
    error: `Model "${resolved.ref.provider}/${resolved.ref.model}" is not allowed. Use \`/models\` to list providers, or \`/models <provider>\` to list models.`,
  };
}

export function resolveContextTokens(params: {
  cfg?: PlayerOneConfig;
  agentCfg: NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]> | undefined;
  provider?: string;
  /** Undefined when nothing names a model; the configured cap or the platform window then answers. */
  model: string | undefined;
}): number {
  // One resolver decides a model's window: `resolveContextTokensForModel`, the
  // same one the runner, the persisted session row (directive-handling.persist)
  // and the context gauge read. This reader used to ask `lookupContextTokens`
  // for the bare model id on its own, which knows nothing about the per-model
  // `context1m` parameter and cannot tell two provider surfaces apart, so a 1M
  // Anthropic session reported 200k here while every other reader said 1M
  // (task #143).
  //
  // `agents.defaults.contextTokens` is a CAP, as its own declaration says and
  // as the runner applies it (`resolveContextWindowInfo`: only when smaller).
  // This read used to take it as an override -- config first, unconditionally
  // -- so a 372k model on an instance that set the cap to 1M recorded a 1M
  // window, and the context gauge divided by it (#573, the third defect).
  const cap = params.agentCfg?.contextTokens;
  const resolved = resolveContextTokensForModel({
    cfg: params.cfg,
    provider: params.provider,
    model: params.model,
    contextTokensCap: cap,
    allowAsyncLoad: false,
  });
  if (resolved !== undefined) {
    return resolved;
  }
  // An unknown model still answers, and the cap still bounds the fallback.
  return typeof cap === "number" && cap > 0 && cap < DEFAULT_CONTEXT_TOKENS ? cap : DEFAULT_CONTEXT_TOKENS;
}
