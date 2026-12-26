import type { AccountPool } from "@/gateway/accountPools";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME } from "@/gateway/accountPools";
import { UNREADABLE_ACTIVE_POOL_ID, type ActivePoolSource } from "@/gateway/poolContext";
import type {
  ResolvedRoute,
  RouteDroppedModel,
  RoutingTable,
  RoutingUnavailableModel,
} from "@/gateway/routing";
import { isAutoPick, listRefModels } from "@/gateway/routing";
import { displayModelName } from "@/components/modelProviders";
import { inForceSentence, sourceLabel } from "@/components/pools/pool-chooser-model";
import {
  formatPinnedAccountLabel,
  parseChainEntryRef,
  resolveChainEntryModel,
} from "@/lib/chainEntryDisplay";
import { resolveChainEntryState } from "@/lib/modelAvailability";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

/**
 * Pure derivation for the "What decides?" explainer trace on Admin > Routing & Models > Chat & Rules.
 *
 * Models the exact 6-step resolution chain (05-ui-map-and-screens.md §2B):
 *   Session pin → Chat route → Rule → Pool strategy → Default strategy → Pool account order
 *
 * Every label is plain English: never prints raw UUIDs or `via:cliproxy:*` strings.
 */

export type TraceStepId =
  | "session_pin"
  | "chat_route"
  | "rule"
  | "pool_strategy"
  | "default_strategy"
  | "pool_account_order";

export type TraceStepState = "won" | "stopped" | "passed" | "not_reached";

export interface TraceStep {
  id: TraceStepId;
  label: string;
  state: TraceStepState;
  detail: string;
}

export interface SkippedTraceItem {
  key: string;
  modelLabel: string;
  reason: string;
  tone: "intent" | "automatic";
}

export interface WhatDecidesTraceModel {
  steps: TraceStep[];
  winningStepId: TraceStepId | null;
  activePoolName: string;
  activePoolSource: ActivePoolSource | null;
  activePoolSourceLabel: string | null;
  activePoolReason: string | null;
  activePoolExists: boolean;
  poolStoreUnavailableFenced: boolean;
  poolRefused: boolean;
  poolRefusalReason: string | null;
  poolConfirmationNote: string | null;
  poolSimulationNote: string | null;
  poolChatDisabled: boolean;
  winningModelLabel: string | null;
  winningEffort: string | null;
  decidingSummary: string;
  skipped: SkippedTraceItem[];
}

const STEP_ORDER: ReadonlyArray<{ id: TraceStepId; label: string }> = [
  { id: "session_pin", label: "Session pin" },
  { id: "chat_route", label: "Chat route" },
  { id: "rule", label: "Rule" },
  { id: "pool_strategy", label: "Pool strategy" },
  { id: "default_strategy", label: "Default strategy" },
  { id: "pool_account_order", label: "Pool account order" },
];

const DROPPED_REASONS: Record<RouteDroppedModel["reason"], { text: string; tone: "intent" | "automatic" }> = {
  unparseable: { text: "Could not read this model reference", tone: "automatic" },
  not_in_catalog: { text: "Not in the model catalogue", tone: "automatic" },
  flagged_unavailable: { text: "Temporarily unavailable", tone: "automatic" },
  operator_ignored: { text: "Ignored by you", tone: "intent" },
  provider_not_connected: { text: "No connected account for this service", tone: "automatic" },
  provider_disabled: { text: "Switched off by you", tone: "intent" },
  account_not_routable: { text: "Accounts set to only when you pick them", tone: "intent" },
  model_not_routable: { text: "Only when you pick it (set by you)", tone: "intent" },
  account_removed: { text: "Its account was removed", tone: "automatic" },
  router_name: { text: "Names the router, not one of its accounts", tone: "automatic" },
  not_used_in_arc: { text: "Not used in Arc (switched off in its account window)", tone: "intent" },
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const INLINE_UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
const VIA_ID_PATTERN = /via:[^\s),]+/giu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Never leak internal UUIDs or `via:cliproxy:*` strings in operator copy. */
export function sanitizeTraceText(text: string, pools?: readonly AccountPool[]): string {
  let clean = text.replace(VIA_ID_PATTERN, "routed account");
  if (pools && pools.length > 0) {
    for (const pool of pools) {
      if (
        pool.id &&
        pool.id !== DEFAULT_POOL_ID &&
        pool.id !== UNREADABLE_ACTIVE_POOL_ID &&
        clean.includes(pool.id)
      ) {
        const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(pool.id)}(?![A-Za-z0-9_-])`, "gu");
        clean = clean.replace(pattern, pool.name);
      }
    }
  }
  clean = clean.replace(INLINE_UUID_PATTERN, "deleted pool");
  return clean.trim();
}

function traceSourceLabel(source: ActivePoolSource): string {
  return source === "session_explicit" ? "Your pick" : sourceLabel(source);
}

function resolvePoolDisplayName(id: string, pools: readonly AccountPool[]): string | null {
  const trimmed = id.trim();
  if (!trimmed) return null;
  const lowered = trimmed.toLowerCase();
  const found = pools.find((pool) => pool.id.toLowerCase() === lowered);
  if (found) return found.name;
  if (lowered === DEFAULT_POOL_ID) {
    const defaultPool = pools.find((pool) => pool.isDefault || pool.id === DEFAULT_POOL_ID);
    return defaultPool?.name ?? DEFAULT_POOL_NAME;
  }
  return null;
}

function buildPoolConfirmationNote(params: {
  activePoolName: string;
  activePoolExists: boolean;
  storeUnavailableFenced: boolean;
  poolRefused: boolean;
  route: ResolvedRoute | null;
  pools: readonly AccountPool[];
}): string | null {
  const { activePoolName, activePoolExists, storeUnavailableFenced, poolRefused, route, pools } = params;
  if (!route?.activePool?.needsConfirmation || !activePoolExists || storeUnavailableFenced || poolRefused) {
    return null;
  }
  const policy = route.projectPoolPolicy;
  const rawProjectName = policy?.projectName?.trim();
  const projectLabel = rawProjectName ? sanitizeTraceText(rawProjectName, pools) : null;
  const allowedIds =
    (policy?.effectiveAllowedPools?.length ?? 0) > 0
      ? (policy?.effectiveAllowedPools ?? [])
      : (policy?.allowedPools ?? []);
  const allowedNames: string[] = [];
  let unknownCount = 0;
  for (const id of allowedIds) {
    const label = resolvePoolDisplayName(id, pools);
    if (!label) {
      unknownCount += 1;
    } else if (!allowedNames.includes(label)) {
      allowedNames.push(label);
    }
  }
  const allResolved = allowedIds.length > 0 && unknownCount === 0 && allowedNames.length > 0;
  if (projectLabel && allResolved) {
    return `A real chat in ${projectLabel} would ask you to confirm ${activePoolName} (allowed here: ${allowedNames.join(", ")}).`;
  }
  if (projectLabel) {
    return `${activePoolName} is outside ${projectLabel}'s allowed pools — a real chat in ${projectLabel} would ask you to confirm it.`;
  }
  if (allResolved) {
    return `A real chat would ask you to confirm ${activePoolName} (allowed here: ${allowedNames.join(", ")}).`;
  }
  return `${activePoolName} is outside this project's allowed pools — a real chat would ask you to confirm it.`;
}

function safePoolResolution(
  pools: readonly AccountPool[],
  requestedPoolId: string | undefined,
  route: ResolvedRoute | null,
): {
  pool: AccountPool | undefined;
  id: string;
  name: string;
  source: ActivePoolSource | null;
  exists: boolean;
  storeUnavailableFenced: boolean;
  poolRefused: boolean;
} {
  // Prefer the pool `routing.test` actually resolved (`activePool` or `route.poolId`) over a default fallback,
  // so simulating an agent or project shows its real pool rather than masking it as Default Pool.
  const poolRefused = route?.poolRefused === true;
  const explicitMissing = route?.poolExists === false || route?.activePool?.exists === false;
  const effectiveId =
    route?.activePool?.id ||
    route?.poolId ||
    requestedPoolId ||
    (poolRefused && explicitMissing ? "" : DEFAULT_POOL_ID);
  const source = route?.activePool?.source ?? route?.poolSource ?? null;
  const unreadableSentinel = effectiveId === UNREADABLE_ACTIVE_POOL_ID;
  const storeUnavailableFenced =
    route?.poolStoreUnavailableFenced === true || unreadableSentinel;
  if (unreadableSentinel) {
    return {
      pool: undefined,
      id: UNREADABLE_ACTIVE_POOL_ID,
      name: "Account pools",
      source,
      exists: false,
      storeUnavailableFenced: true,
      poolRefused,
    };
  }
  const matched = effectiveId ? pools.find((pool) => pool.id === effectiveId) : undefined;
  const exists = explicitMissing
    ? false
    : matched !== undefined ||
      effectiveId === DEFAULT_POOL_ID ||
      Boolean(route?.activePool?.name || route?.poolName);

  // Unknown or unreadable refused pool: never fall back to Default Pool.
  if (poolRefused && !exists) {
    if (matched && effectiveId !== DEFAULT_POOL_ID) {
      return {
        pool: matched,
        id: matched.id,
        name: matched.name,
        source,
        exists: false,
        storeUnavailableFenced,
        poolRefused: true,
      };
    }
    if (!effectiveId || effectiveId === DEFAULT_POOL_ID) {
      return {
        pool: undefined,
        id: effectiveId,
        name: "Account pools",
        source,
        exists: false,
        storeUnavailableFenced,
        poolRefused: true,
      };
    }
    const reportedName = route?.activePool?.name ?? route?.poolName;
    if (reportedName && !UUID_PATTERN.test(reportedName.trim()) && reportedName.trim() !== effectiveId) {
      return {
        pool: undefined,
        id: effectiveId,
        name: sanitizeTraceText(reportedName, pools),
        source,
        exists: false,
        storeUnavailableFenced,
        poolRefused: true,
      };
    }
    return {
      pool: undefined,
      id: effectiveId,
      name: "Unavailable pool",
      source,
      exists: false,
      storeUnavailableFenced,
      poolRefused: true,
    };
  }

  if (matched) {
    return { pool: matched, id: matched.id, name: matched.name, source, exists, storeUnavailableFenced, poolRefused };
  }
  const reportedName = route?.activePool?.name ?? route?.poolName;
  if (reportedName && !UUID_PATTERN.test(reportedName.trim()) && reportedName.trim() !== effectiveId) {
    return {
      pool: undefined,
      id: effectiveId,
      name: sanitizeTraceText(reportedName, pools),
      source,
      exists,
      storeUnavailableFenced,
      poolRefused,
    };
  }
  const defaultPool = pools.find((pool) => pool.isDefault || pool.id === DEFAULT_POOL_ID);
  if (effectiveId === DEFAULT_POOL_ID) {
    return {
      pool: defaultPool,
      id: DEFAULT_POOL_ID,
      name: defaultPool?.name ?? DEFAULT_POOL_NAME,
      source,
      exists,
      storeUnavailableFenced,
      poolRefused,
    };
  }
  if (!exists) {
    return {
      pool: undefined,
      id: effectiveId,
      name: "Deleted pool",
      source,
      exists: false,
      storeUnavailableFenced,
      poolRefused,
    };
  }
  return {
    pool: undefined,
    id: effectiveId,
    name: UUID_PATTERN.test(effectiveId.trim()) ? "Deleted pool" : sanitizeTraceText(effectiveId, pools),
    source,
    exists: !UUID_PATTERN.test(effectiveId.trim()),
    storeUnavailableFenced,
    poolRefused,
  };
}

function buildActivePoolReason(params: {
  id: string;
  name: string;
  source: ActivePoolSource | null;
  exists: boolean;
  storeUnavailableFenced: boolean;
  poolRefused: boolean;
  poolRefusalReason: string | null;
  route: ResolvedRoute | null;
  pools: readonly AccountPool[];
}): string | null {
  const { id, name, source, exists, storeUnavailableFenced, poolRefused, poolRefusalReason, route, pools } = params;
  if (poolRefused && poolRefusalReason) {
    // The refusal reason is shown directly in the summary and notice; avoid repeating it.
    return null;
  }
  if (storeUnavailableFenced) {
    return id === UNREADABLE_ACTIVE_POOL_ID
      ? "Pool settings could not be read, so chat paused until the store recovers."
      : "Pool settings could not be read; fenced to an empty Default Pool.";
  }
  if (poolRefused && !exists) {
    return "This account pool is unavailable, so nothing runs on it.";
  }
  if (!exists) {
    return "The assigned account pool was deleted, so nothing runs on it.";
  }
  if (!source) return null;
  if (source === "session_explicit") {
    return `${name} is in force: picked by you.`;
  }
  if (source === "project" && route?.projectPoolPolicy?.projectName) {
    return `${name} is in force: ${sanitizeTraceText(route.projectPoolPolicy.projectName, pools)}'s pool.`;
  }
  return inForceSentence({
    id,
    name,
    source,
    exists: true,
    payerSummary: null,
    inheritedFallback: null,
  });
}

export function formatModelLabel(ref: string, models: readonly ModelChoice[]): string {
  const found = resolveChainEntryModel(ref, models);
  if (found) return displayModelName({ id: found.id, name: found.name, provider: found.provider });
  const { modelRef } = parseChainEntryRef(ref);
  const clean = sanitizeTraceText(modelRef);
  const slash = clean.indexOf("/");
  if (slash > 0 && slash < clean.length - 1) {
    return displayModelName({ id: clean.slice(slash + 1), provider: clean.slice(0, slash) });
  }
  return displayModelName({ id: clean });
}

function resolveWinningStepId(
  route: ResolvedRoute | null,
  sessionPinModel: string | undefined,
  pool: AccountPool | undefined,
  poolCanRun: boolean,
): TraceStepId | null {
  if (!poolCanRun) return null;
  if (sessionPinModel?.trim()) return "session_pin";
  if (!route) return null;
  const decisionSource = route.routeDecision?.source;
  if (decisionSource === "session_pin") return "session_pin";
  if (decisionSource === "chat_route") return "chat_route";
  if (decisionSource === "rule") return "rule";
  if (decisionSource === "pool_strategy") return "pool_strategy";
  if (decisionSource === "default_list") return "default_strategy";
  if (decisionSource === "account_order") return "pool_account_order";
  if (decisionSource === "auto") {
    if (pool?.strategy.kind === "auto") return "pool_strategy";
    return "default_strategy";
  }

  switch (route.source) {
    case "session":
    case "activation":
      return "chat_route";
    case "rule":
      return "rule";
    case "pool_strategy":
      return "pool_strategy";
    case "default":
    case "need":
    case "capability":
      return "default_strategy";
    case "platform":
      return "pool_account_order";
    case "none":
      return null;
  }
}

function stepDetail(params: {
  id: TraceStepId;
  state: TraceStepState;
  stoppedAtPool: boolean;
  poolRefusalReason: string | null;
  route: ResolvedRoute | null;
  table: RoutingTable;
  pools: readonly AccountPool[];
  pool: AccountPool | undefined;
  poolName: string;
  sessionPinModel: string | undefined;
  models: readonly ModelChoice[];
  winningModelLabel: string | null;
}): string {
  const {
    id,
    state,
    stoppedAtPool,
    poolRefusalReason,
    route,
    table,
    pools,
    pool,
    poolName,
    sessionPinModel,
    models,
    winningModelLabel,
  } = params;
  if (state === "stopped") {
    return poolRefusalReason ?? "This account pool is unavailable — routing stopped here.";
  }
  if (state === "not_reached") {
    return stoppedAtPool
      ? "Not reached — routing stopped at the pool step"
      : "Not needed — an earlier step decided";
  }

  switch (id) {
    case "session_pin":
      if (state === "won" && sessionPinModel) {
        return `Chat pinned to ${formatModelLabel(sessionPinModel, models)}`;
      }
      if (sessionPinModel?.trim()) {
        return `Chat pinned to ${formatModelLabel(sessionPinModel, models)}, but this pool cannot run chat`;
      }
      return state === "won" ? "Chat pin is active" : "No session pin set";

    case "chat_route":
      return state === "won" ? "Per-chat route override matched" : "No per-chat route override";

    case "rule":
      if (state === "won") {
        if (route?.routeDecision?.label) return sanitizeTraceText(route.routeDecision.label, pools);
        return route?.matchedRuleId
          ? `Matched rule (${sanitizeTraceText(route.matchedRuleId, pools)})`
          : "Matched an Advanced Routing rule";
      }
      return (table.rules?.length ?? 0) > 0 ? "No Advanced Routing rule matched this context" : "No Advanced Routing rules configured";

    case "pool_strategy":
      if (pool?.strategy.kind === "profile") {
        return state === "won"
          ? `${poolName} uses its own routing profile`
          : `${poolName} has a routing profile`;
      }
      if (pool?.strategy.kind === "auto") {
        return state === "won"
          ? `${poolName} picks automatically with Auto`
          : `${poolName} uses Auto`;
      }
      return `${poolName} follows default routing`;

    case "default_strategy":
      if (isAutoPick(table.default) || route?.autoPick) {
        return state === "won"
          ? `Auto chooses the model inside ${poolName}`
          : "Auto is off";
      }
      if (listRefModels(table, table.default).length > 0) {
        return state === "won"
          ? winningModelLabel
            ? `Default model list picked ${winningModelLabel}`
            : "Default model list matched"
          : "Default model list had no ready model";
      }
      if (state === "won" && route?.source === "need") {
        return "Built-in background job need matched";
      }
      return "No explicit default chain — falls through to pool order";

    case "pool_account_order":
      if (state === "won") {
        return winningModelLabel
          ? `First ready account in ${poolName} serves ${winningModelLabel}`
          : `Follows ${poolName} account order`;
      }
      return pool?.disabledKinds?.chat
        ? `Chat is switched off for ${poolName}`
        : `No ready chat account in ${poolName}`;
  }
}

function formatNotUsedInArcSkipReason(
  ref: string,
  models: readonly ModelChoice[],
  providers?: readonly ProviderMeta[],
): string {
  const { modelRef, profile } = parseChainEntryRef(ref);
  const model = resolveChainEntryModel(ref, models);
  const provider = model?.provider ?? (modelRef.includes("/") ? modelRef.split("/")[0] : undefined);
  const account = profile
    ? formatPinnedAccountLabel(profile, {
        provider,
        providers,
        includeProviderWhenUnnamed: true,
      })
    : undefined;
  const label = account ? sanitizeTraceText(account) : formatModelLabel(ref, models);
  // The same words as the not_used_in_arc reason, so the skip line and the dropped label never drift apart.
  const reason = DROPPED_REASONS.not_used_in_arc.text;
  return `skipped: ${label}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
}

/**
 * Destination for the active pool link in "What decides?": opens that pool's tab
 * on Accounts & Pools when the pool exists and is readable, or plain `/admin/accounts`
 * when it was deleted or the pool store could not be read.
 */
export function resolveWhatDecidesPoolHref(params: {
  route: ResolvedRoute | null;
  pools: readonly AccountPool[];
  activePoolId?: string;
}): string {
  const resolved = safePoolResolution(params.pools, params.activePoolId, params.route);
  if (!resolved.exists || resolved.storeUnavailableFenced) {
    return "/admin/accounts";
  }
  return `/admin/accounts?pool=${encodeURIComponent(resolved.id)}`;
}

export function buildWhatDecidesTrace(params: {
  route: ResolvedRoute | null;
  table: RoutingTable;
  pools: readonly AccountPool[];
  activePoolId?: string;
  connectedModels: readonly ModelChoice[];
  connectedProviders?: readonly ProviderMeta[];
  unavailable: readonly RoutingUnavailableModel[];
  sessionPinModel?: string;
  now?: number;
}): WhatDecidesTraceModel {
  const {
    route,
    table,
    pools,
    activePoolId: activePoolIdParam,
    connectedModels,
    connectedProviders,
    unavailable,
    sessionPinModel,
  } = params;
  const now = params.now ?? Date.now();
  const {
    pool,
    id: activePoolId,
    name: activePoolName,
    source: activePoolSource,
    exists: activePoolExists,
    storeUnavailableFenced: poolStoreUnavailableFenced,
    poolRefused,
  } = safePoolResolution(pools, activePoolIdParam, route);
  const poolRefusalReason =
    poolRefused && route?.reason ? sanitizeTraceText(route.reason, pools) : null;
  const activePoolSourceLabel = activePoolSource ? traceSourceLabel(activePoolSource) : null;
  const activePoolReason = buildActivePoolReason({
    id: activePoolId,
    name: activePoolName,
    source: activePoolSource,
    exists: activePoolExists,
    storeUnavailableFenced: poolStoreUnavailableFenced,
    poolRefused,
    poolRefusalReason,
    route,
    pools,
  });
  const poolConfirmationNote = buildPoolConfirmationNote({
    activePoolName,
    activePoolExists,
    storeUnavailableFenced: poolStoreUnavailableFenced,
    poolRefused,
    route,
    pools,
  });
  const rawSimulationNote = route?.activePool?.simulationNote?.trim();
  const poolSimulationNote =
    rawSimulationNote && activePoolExists && !poolStoreUnavailableFenced && !poolRefused
      ? sanitizeTraceText(rawSimulationNote, pools)
      : null;
  const poolChatDisabled = pool?.disabledKinds?.chat === true;
  const poolCanRun = activePoolExists && !poolStoreUnavailableFenced && !poolChatDisabled && !poolRefused;

  const winningStepId = resolveWinningStepId(route, sessionPinModel, pool, poolCanRun);
  const winningIndex = winningStepId ? STEP_ORDER.findIndex((step) => step.id === winningStepId) : -1;
  const stoppedStepId: TraceStepId | null = winningIndex === -1 && poolRefused ? "pool_strategy" : null;
  const stoppedIndex = stoppedStepId ? STEP_ORDER.findIndex((step) => step.id === stoppedStepId) : -1;

  const winningModelLabel = !poolCanRun
    ? null
    : sessionPinModel?.trim()
      ? formatModelLabel(sessionPinModel.trim(), connectedModels)
      : route?.routeDecision?.effectiveModel?.label
        ? sanitizeTraceText(route.routeDecision.effectiveModel.label, pools)
        : route?.primary
          ? formatModelLabel(`${route.primary.provider}/${route.primary.model}`, connectedModels)
          : null;

  const winningEffort =
    route?.routeDecision?.effectiveModel?.effort ??
    route?.effort?.[0]?.level ??
    null;

  const steps: TraceStep[] = STEP_ORDER.map((step, index) => {
    const state: TraceStepState =
      winningIndex !== -1
        ? index === winningIndex
          ? "won"
          : index < winningIndex
            ? "passed"
            : "not_reached"
        : stoppedIndex !== -1
          ? index === stoppedIndex
            ? "stopped"
            : index < stoppedIndex
              ? "passed"
              : "not_reached"
          : "passed";
    return {
      id: step.id,
      label: step.label,
      state,
      detail: stepDetail({
        id: step.id,
        state,
        stoppedAtPool: stoppedIndex !== -1,
        poolRefusalReason,
        route,
        table,
        pools,
        pool,
        poolName: activePoolName,
        sessionPinModel,
        models: connectedModels,
        winningModelLabel,
      }),
    };
  });

  // Collect skipped models/accounts from both routing.test (`passedOver` / `dropped`) and live availability.
  const skippedMap = new Map<string, SkippedTraceItem>();

  for (const item of route?.passedOver ?? []) {
    const fallbackMeta = DROPPED_REASONS[item.reason as RouteDroppedModel["reason"]];
    const reasonText =
      item.reason === "not_used_in_arc"
        ? item.why && /not used in Arc/i.test(item.why)
          ? sanitizeTraceText(item.why.startsWith("skipped:") ? item.why : `skipped: ${item.why}`)
          : formatNotUsedInArcSkipReason(item.ref, connectedModels, connectedProviders)
        : item.why
          ? sanitizeTraceText(item.why)
          : fallbackMeta?.text ?? sanitizeTraceText(item.reason);
    skippedMap.set(item.ref, {
      key: item.ref,
      modelLabel: formatModelLabel(item.ref, connectedModels),
      reason: reasonText,
      tone: fallbackMeta?.tone ?? "automatic",
    });
  }

  for (const dropped of route?.dropped ?? []) {
    if (skippedMap.has(dropped.ref)) continue;
    const meta = DROPPED_REASONS[dropped.reason];
    const reason =
      dropped.reason === "not_used_in_arc"
        ? formatNotUsedInArcSkipReason(dropped.ref, connectedModels, connectedProviders)
        : meta?.text ?? sanitizeTraceText(dropped.reason);
    skippedMap.set(dropped.ref, {
      key: dropped.ref,
      modelLabel: formatModelLabel(dropped.ref, connectedModels),
      reason,
      tone: meta?.tone ?? "automatic",
    });
  }

  // Also check live chain entries for cooling/off/ignored/not-used-in-arc states from evaluateAvailability / models.list.
  const chainToInspect = [
    ...(route?.primary ? [`${route.primary.provider}/${route.primary.model}`] : []),
    ...(route?.fallbacks ?? []),
    ...listRefModels(table, table.default),
  ];
  for (const ref of chainToInspect) {
    if (skippedMap.has(ref)) continue;
    const state = resolveChainEntryState({ ref, models: connectedModels, flags: unavailable, now });
    if (state.blocked || state.cooling) {
      const chip = state.chips[0];
      const reason = state.notUsedInArc
        ? formatNotUsedInArcSkipReason(ref, connectedModels, connectedProviders)
        : sanitizeTraceText(chip?.title ?? chip?.text ?? state.summary ?? "Unavailable right now");
      skippedMap.set(ref, {
        key: ref,
        modelLabel: formatModelLabel(ref, connectedModels),
        reason,
        tone: chip?.tone ?? (state.cooling ? "automatic" : "intent"),
      });
    }
  }

  if (poolChatDisabled) {
    skippedMap.set(`pool:${activePoolName}`, {
      key: `pool:${activePoolName}`,
      modelLabel: activePoolName,
      reason: "Chat is switched off in this pool's capability settings",
      tone: "intent",
    });
  }

  let decidingSummary: string;
  if (poolRefused && poolRefusalReason) {
    decidingSummary = poolRefusalReason;
  } else if (poolStoreUnavailableFenced) {
    decidingSummary =
      activePoolId === UNREADABLE_ACTIVE_POOL_ID
        ? "Pool settings could not be read, so chat paused until the store recovers."
        : "Pool settings could not be read; fenced to an empty Default Pool.";
  } else if (poolRefused && !activePoolExists) {
    decidingSummary = "This account pool is unavailable, so nothing runs on it.";
  } else if (!activePoolExists) {
    decidingSummary = `Assigned pool (${activePoolName}) was deleted, so nothing runs on it.`;
  } else if (poolChatDisabled) {
    decidingSummary = `Chat is switched off for ${activePoolName}.`;
  } else if (winningStepId === "session_pin" && winningModelLabel) {
    decidingSummary = `Session pin wins: runs ${winningModelLabel} in ${activePoolName}.`;
  } else if (winningStepId && winningModelLabel) {
    const winningStep = steps.find((s) => s.id === winningStepId);
    decidingSummary = `${winningStep?.label ?? "Routing"} decides: ${winningModelLabel} in ${activePoolName}.`;
  } else if (route?.autoPick) {
    decidingSummary = `Auto picks the model on the first turn in ${activePoolName}.`;
  } else if (route?.reason) {
    decidingSummary = sanitizeTraceText(route.reason, pools);
  } else {
    decidingSummary = `No ready chat model in ${activePoolName}. Connect or enable an account in Accounts & Pools.`;
  }

  return {
    steps,
    winningStepId,
    activePoolName,
    activePoolSource,
    activePoolSourceLabel,
    activePoolReason,
    activePoolExists,
    poolStoreUnavailableFenced,
    poolRefused,
    poolRefusalReason,
    poolConfirmationNote,
    poolSimulationNote,
    poolChatDisabled,
    winningModelLabel,
    winningEffort,
    decidingSummary,
    skipped: [...skippedMap.values()],
  };
}
