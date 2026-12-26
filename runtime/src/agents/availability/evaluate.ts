/**
 * Runtime availability & eligibility verdict evaluator (D-1203; plan 02-availability-and-routing.md §1).
 *
 * Single runtime entry point (`evaluateAvailability`) that gathers point-queried /
 * in-memory state (zero full scans) and hands it to the pure canon rules in
 * `canon/availability-verdict.ts`:
 *   1. Provider & connection facts (`providers.db`, `VirtualAccountAdapter.connectionHealth`,
 *      `servedModels`, `servedKinds`, `display.status`, canon `accountKind`, `canBill`),
 *   2. Account state (`operatorDisabled`, `agentDisable`, `auth_expired`, account-wide
 *      cooldowns / usage limits, per-account/per-model `ProfileUsageStats.modelCooldowns`),
 *   3. Model & kind switches (`routing_unavailable`, `routing_model_switches`, account
 *      `Used for` place for `accountUseOf(kind)`),
 *   4. Pool layer (`pools-store.ts` `readAccountPool`, `disabledKinds`, flat `accountOrder`,
 *      falling back cleanly to Default Pool / legacy seeded order when unseeded),
 *   5. Billing consent (`accountKind` + `ownerBilling` + `accountYes` / `stepOpenAt`).
 */

import { type AccountKind, accountKindOf } from "../../canon/account-kind.js";
import {
  type AvailabilityAccountInput,
  type AvailabilityQuery,
  type AvailabilityVerdict,
  decideAvailabilityVerdict,
} from "../../canon/availability-verdict.js";
import {
  type AgentDisable,
  isProviderSwitchedOff,
  resolveOperatorDisabledProviderIds,
} from "../../canon/availability.js";
import { billingPhraseOfRow, credentialDrawsPaidExtra, phraseCanBill } from "../../canon/billing-phrase.js";
import { isModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import type { ModelSwitch } from "../../canon/model-routability.js";
import {
  isProviderExtensionInstalled,
  type ProviderExtensionInstalledResolver,
} from "../../canon/provider-extension-installed.js";
import { accountUseOf, type RoutingKind } from "../../canon/routing-kinds.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { accountUseRefusal, accountUseSubject } from "../auth-profiles/account-use-refusal.js";
import {
  evaluateStoredCredentialEligibility,
  isManagedInfrastructureCredential,
} from "../auth-profiles/credential-state.js";
import {
  isCredentialExtensionInstalled,
  mayCredentialExtensionServe,
  missingExtensionHintForCredential,
} from "../auth-profiles/extension-ready.js";
import { getActiveModelCooldown } from "../auth-profiles/model-cooldowns.js";
import { resolveStoredProfileOwnerBilling } from "../auth-profiles/owner-billing-read.js";
import {
  accountKindOfStoredProfile,
  everyUseWaits,
  isKeylessStoredProfile,
  isPlaceStepOpen,
  readAccountPlace,
  servedKindsOfStoredProfile,
  storedAccountPlace,
} from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { modelKey } from "../model-key.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import { readProviders } from "../providers/store.js";
import { getVirtualAccountAdapter, type VirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  UNREADABLE_POOL_DISPLAY_NAME,
  warnRoutingDbDegraded,
} from "../routing/pool-fence-seen.js";
import {
  type AccountPool,
  buildDefaultPoolAccountOrder,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  readAccountPool,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../routing/pools-store.js";
import { readModelSwitches, readOperatorIgnoredModelKeys, readRoutingTable } from "../routing/store.js";

export type EvaluateAvailabilityDeps = {
  /** Auth profile store (defaults to the runtime's canonical store without keychain prompts). */
  store?: AuthProfileStore | null;
  agentDir?: string;
  /** Provider enabled/disabled rows (defaults to `readProviders()`). */
  providers?: ReadonlyArray<{ id: string; enabled: boolean }>;
  /** Pool reader (defaults to `readAccountPool`). */
  readPool?: (poolId: string) => AccountPool | undefined;
  /** Legacy provider order fallback when `account_pools` is unseeded. */
  readLegacyProviderOrder?: () => readonly string[];
  /** Operator-ignored model keys (defaults to `readOperatorIgnoredModelKeys()`). */
  ignoredModelKeys?: ReadonlySet<string>;
  /** Model switches for `query.kind` (defaults to `readModelSwitches(query.kind)`). */
  modelSwitches?: { allowed: readonly string[]; blocked: readonly string[]; off: readonly string[] };
  /** Adapter lookup for `connectionHealth` and presence (defaults to `getVirtualAccountAdapter`). */
  getAdapter?: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
  /** Manifest-only extension check (defaults to `isProviderExtensionInstalled`). */
  isExtensionInstalled?: ProviderExtensionInstalledResolver;
  /** Optional durable agent disables keyed by profileId. */
  agentDisables?: Readonly<Record<string, AgentDisable>>;
  /** Per-account, per-model refusal memo reader (defaults to `isModelRefusedByAccount`). */
  isModelRefused?: (params: { provider: string; modelId: string; profileId: string; now: number }) => boolean;
  /** Human-readable model label override. */
  modelLabel?: string;
  /** Clock override when `query.now` is omitted. */
  now?: () => number;
};

type ResolvedPoolView = {
  id: string;
  name: string;
  isDefault: boolean;
  accountOrder: string[];
  disabledKinds?: Partial<Record<RoutingKind, true>>;
};

function safeReadStore(deps?: EvaluateAvailabilityDeps): AuthProfileStore | null {
  if (deps?.store !== undefined) {
    return deps.store;
  }
  try {
    return ensureAuthProfileStore(deps?.agentDir, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

function safeReadProviders(deps?: EvaluateAvailabilityDeps): ReadonlyArray<{ id: string; enabled: boolean }> {
  if (deps?.providers !== undefined) {
    return deps.providers;
  }
  try {
    return readProviders();
  } catch {
    return [];
  }
}

function safeReadIgnored(deps?: EvaluateAvailabilityDeps): ReadonlySet<string> {
  if (deps?.ignoredModelKeys !== undefined) {
    return deps.ignoredModelKeys;
  }
  try {
    return readOperatorIgnoredModelKeys();
  } catch {
    return new Set();
  }
}

function safeReadSwitches(
  kind: RoutingKind,
  deps?: EvaluateAvailabilityDeps,
): { allowed: readonly string[]; blocked: readonly string[]; off: readonly string[] } {
  if (deps?.modelSwitches !== undefined) {
    return deps.modelSwitches;
  }
  try {
    return readModelSwitches(kind);
  } catch {
    return { allowed: [], blocked: [], off: [] };
  }
}

function safeReadLegacyProviderOrder(deps?: EvaluateAvailabilityDeps): readonly string[] {
  if (deps?.readLegacyProviderOrder !== undefined) {
    return deps.readLegacyProviderOrder();
  }
  try {
    return readRoutingTable().providerOrder ?? [];
  } catch {
    return [];
  }
}

function safeReadPool(
  poolId: string,
  deps?: EvaluateAvailabilityDeps,
): { status: "found"; pool: AccountPool } | { status: "missing" } | { status: "threw" } {
  const reader = deps?.readPool ?? readAccountPool;
  try {
    const pool = reader(poolId);
    return pool ? { status: "found", pool } : { status: "missing" };
  } catch {
    return { status: "threw" };
  }
}

function keyMatches(keys: Iterable<string>, canonicalKey: string, rawKey: string): boolean {
  const canonicalLower = canonicalKey.toLowerCase();
  const rawLower = rawKey.toLowerCase();
  for (const entry of keys) {
    const lower = entry.trim().toLowerCase();
    if (lower === canonicalLower || lower === rawLower) {
      return true;
    }
  }
  return false;
}

function resolveModelSwitch(
  switches: { allowed: readonly string[]; blocked: readonly string[]; off: readonly string[] },
  canonicalKey: string,
  rawKey: string,
): ModelSwitch | undefined {
  if (keyMatches(switches.off, canonicalKey, rawKey)) {
    return "off";
  }
  if (keyMatches(switches.allowed, canonicalKey, rawKey)) {
    return "always";
  }
  if (keyMatches(switches.blocked, canonicalKey, rawKey)) {
    return "never";
  }
  return undefined;
}

type BatchAvailabilitySnapshot = {
  disabledProviders: ReadonlySet<string>;
  providerProfileIdsByProvider: ReadonlyMap<string, readonly string[]>;
  readPoolResultById: Map<string, ReturnType<typeof safeReadPool>>;
  legacyProviderOrder?: readonly string[];
};

function resolveActivePool(params: {
  requestedPoolId: string;
  store: AuthProfileStore | null;
  providerProfileIds: readonly string[];
  deps?: EvaluateAvailabilityDeps;
  batchSnapshot?: BatchAvailabilitySnapshot;
}): ResolvedPoolView {
  let readResult = params.batchSnapshot?.readPoolResultById.get(params.requestedPoolId);
  if (!readResult) {
    readResult = safeReadPool(params.requestedPoolId, params.deps);
    params.batchSnapshot?.readPoolResultById.set(params.requestedPoolId, readResult);
  }
  if (readResult.status === "found") {
    return readResult.pool;
  }
  // Only synthesize the legacy Default Pool fallback when evaluating the built-in Default Pool
  // on an unseeded store, or on an unfenced install when routing.db is unavailable.
  // On a fenced install, an unavailable/throwing routing.db resolves to an empty Default list
  // so stored accounts fail closed. Any missing or unreadable non-default pool MUST fail closed.
  if (params.requestedPoolId === DEFAULT_ACCOUNT_POOL_ID) {
    const storeUnavailable =
      readResult.status === "threw" ||
      ((!params.deps?.readPool || params.deps.readPool === readAccountPool) && !isRoutingStoreAvailable());
    if (storeUnavailable) {
      if (isPoolFenceSeen()) {
        return {
          id: DEFAULT_ACCOUNT_POOL_ID,
          name: DEFAULT_ACCOUNT_POOL_NAME,
          isDefault: true,
          accountOrder: [],
        };
      }
      warnRoutingDbDegraded();
    }
    let legacyProviderOrder = params.batchSnapshot?.legacyProviderOrder;
    if (legacyProviderOrder === undefined) {
      legacyProviderOrder = safeReadLegacyProviderOrder(params.deps);
      if (params.batchSnapshot) {
        params.batchSnapshot.legacyProviderOrder = legacyProviderOrder;
      }
    }
    const accountOrder = buildDefaultPoolAccountOrder({
      providerOrder: legacyProviderOrder,
      accountOrderByProvider: params.store?.order,
      allProfileIds: params.providerProfileIds,
      resolveProvider: (id) => params.store?.profiles?.[id]?.provider,
    });
    return {
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder,
    };
  }
  return {
    id: params.requestedPoolId,
    name: params.requestedPoolId === UNREADABLE_ACCOUNT_POOL_ID ? UNREADABLE_POOL_DISPLAY_NAME : params.requestedPoolId,
    isDefault: false,
    accountOrder: [],
  };
}

function orderCandidateProfiles(params: {
  pool: ResolvedPoolView;
  store: AuthProfileStore | null;
  providerProfileIds: readonly string[];
  deps?: EvaluateAvailabilityDeps;
}): Array<{ profileId: string; inPool: boolean }> {
  const providerSet = new Set(params.providerProfileIds);
  const seen = new Set<string>();
  const ordered: Array<{ profileId: string; inPool: boolean }> = [];

  for (const id of params.pool.accountOrder) {
    if (providerSet.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push({ profileId: id, inPool: true });
    }
  }

  const remaining = params.providerProfileIds.filter((id) => !seen.has(id));
  if (remaining.length === 0) {
    return ordered;
  }

  // Every pool, Default included, holds only the accounts in its own list (D-1207); the rest are outside it.
  for (const id of remaining) {
    ordered.push({ profileId: id, inPool: false });
  }
  return ordered;
}

function resolveCredentialState(
  store: AuthProfileStore,
  cred: AuthProfileCredential,
  now: number,
): "ok" | "expired" | "missing" {
  const direct = evaluateStoredCredentialEligibility({ credential: cred, now });
  if (direct.eligible) {
    return "ok";
  }
  if (direct.reasonCode === "expired" || direct.reasonCode === "invalid_expires") {
    return "expired";
  }
  // A virtual account whose parent router connection holds the Vault key stays connected.
  if (isVirtualAccountCredential(cred)) {
    const parent = store.profiles?.[cred.via.connectionProfileId];
    if (parent && evaluateStoredCredentialEligibility({ credential: parent, now }).eligible) {
      return "ok";
    }
  }
  return "missing";
}

function virtualAccountServesModel(
  cred: Extract<AuthProfileCredential, { type: "api_key" }>,
  modelId: string,
): boolean {
  const target = modelId.trim().toLowerCase();
  if (!target) {
    return false;
  }
  const served = cred.servedModels ?? [];
  if (served.some((entry) => entry.trim().toLowerCase() === target)) {
    return true;
  }
  if (cred.wireModelIds) {
    for (const key of Object.keys(cred.wireModelIds)) {
      if (key.trim().toLowerCase() === target) {
        return true;
      }
    }
  }
  return false;
}

function buildAccountInput(params: {
  store: AuthProfileStore;
  profileId: string;
  inPool: boolean;
  normalizedProvider: string;
  query: AvailabilityQuery;
  now: number;
  getAdapter: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
  isExtensionInstalled: ProviderExtensionInstalledResolver;
  hasCustomIsExtensionInstalled: boolean;
  agentDisable?: AgentDisable;
  isModelRefused: (args: { provider: string; modelId: string; profileId: string; now: number }) => boolean;
}): AvailabilityAccountInput | undefined {
  const cred = params.store.profiles?.[params.profileId];
  if (!cred) {
    return undefined;
  }
  const providerMatches = normalizeProviderIdForAuth(cred.provider) === params.normalizedProvider;
  const kind = params.query.kind;
  const use = accountUseOf(kind);
  const modelId = params.query.modelRef.model;
  const credentialState = resolveCredentialState(params.store, cred, params.now);

  const isVirtual = isVirtualAccountCredential(cred);
  let extensionInstalled = true;
  let extensionHint: string | undefined;
  let servesKind = false;
  let servesModel = false;
  let connectionHealth: AvailabilityAccountInput["connectionHealth"];
  let upstreamStatus: AvailabilityAccountInput["upstreamStatus"];

  if (isVirtual) {
    servesKind = providerMatches && (cred.servedKinds.includes(kind) || cred.servedKinds.includes(use));
    servesModel =
      providerMatches &&
      virtualAccountServesModel(cred, modelId) &&
      !params.isModelRefused({
        provider: params.normalizedProvider,
        modelId,
        profileId: params.profileId,
        now: params.now,
      });
    const adapter = params.getAdapter(cred.via.adapter);
    if (adapter) {
      const health = adapter.connectionHealth(cred.via.connectionProfileId, params.now);
      connectionHealth = health.healthy
        ? { healthy: true }
        : { healthy: false, until: health.until, reason: health.reason };
    } else {
      extensionInstalled = mayCredentialExtensionServe(cred, {
        getAdapter: params.getAdapter,
        ...(params.hasCustomIsExtensionInstalled ? { isExtensionInstalled: params.isExtensionInstalled } : {}),
      });
      if (!extensionInstalled) {
        extensionHint = missingExtensionHintForCredential(cred);
      }
    }
    upstreamStatus = cred.display?.status;
  } else {
    extensionInstalled = isCredentialExtensionInstalled(cred, {
      getAdapter: params.getAdapter,
      isExtensionInstalled: params.isExtensionInstalled,
    });
    if (!extensionInstalled) {
      extensionHint = missingExtensionHintForCredential(cred);
    }
    const servedKinds = servedKindsOfStoredProfile(params.store, params.profileId);
    servesKind = providerMatches && (servedKinds.includes(kind) || servedKinds.includes(use));
    servesModel =
      providerMatches &&
      !params.isModelRefused({
        provider: params.normalizedProvider,
        modelId,
        profileId: params.profileId,
        now: params.now,
      });
  }

  const modelProvider = params.query.modelRef.provider;
  const storedPlace = storedAccountPlace(params.store, params.profileId, kind);
  const resolvedPlace = readAccountPlace(params.store, params.profileId, kind, modelId, modelProvider);
  const keyless = isKeylessStoredProfile(params.store, params.profileId, modelId);
  const chargedApart = credentialDrawsPaidExtra(cred);
  const resolvedOwner = resolveStoredProfileOwnerBilling(params.store, params.profileId, modelId);
  const ownerBillingMode = resolvedOwner.mode !== "not_set" ? resolvedOwner.mode : undefined;
  const billsAs = (as: AccountKind | undefined): boolean =>
    phraseCanBill(
      billingPhraseOfRow({
        accountKind: as,
        keyless,
        chargedApart,
        ...(ownerBillingMode ? { ownerBilling: ownerBillingMode } : {}),
      }),
    );
  // A key a plan shares with per-use models bills as the model's provider does; kept out, it counts as able to bill
  // when either does (`storedProfileCanBillEitherWay`).
  const storedKind = accountKindOfStoredProfile(params.store, params.profileId, modelId);
  const accountKind: AccountKind | undefined =
    resolvedPlace === "not_routable" && billsAs(storedKind)
      ? storedKind
      : accountKindOfStoredProfile(params.store, params.profileId, modelId, modelProvider);
  const canBill = billsAs(accountKind);
  // `readAccountPlace` only produces `not_routable` when `storedPlace !== "not_routable"`
  // because a billing hold (`placeOfUnstoredKind` or `placeWithOperatorYes`) demoted the use.
  const billingHold =
    canBill &&
    resolvedPlace === "not_routable" &&
    (isPlaceStepOpen(params.store, params.profileId) || storedPlace !== "not_routable");

  // The account's use switches (Use in Arc, T-1206): the one decider, for this query's turn.
  const useRefusal = accountUseRefusal(params.store, params.profileId, params.query.context);
  const modelCooldown = getActiveModelCooldown(params.store, params.profileId, modelId, params.now);
  const credentialExpiresAt = cred.type === "oauth" || cred.type === "token" ? cred.expires : undefined;

  return {
    profileId: params.profileId,
    provider: cred.provider,
    inPool: params.inPool,
    credentialState,
    servesKind,
    servesModel,
    ...(connectionHealth ? { connectionHealth } : {}),
    ...(upstreamStatus ? { upstreamStatus } : {}),
    stats: params.store.usageStats?.[params.profileId],
    operatorDisable: params.store.operatorDisabled?.[params.profileId],
    ...(useRefusal ? { useRefusal, accountName: accountUseSubject(params.store, params.profileId) } : {}),
    ...(params.agentDisable ? { agentDisable: params.agentDisable } : {}),
    ...(credentialExpiresAt !== undefined ? { credentialExpiresAt } : {}),
    ...(modelCooldown ? { modelCooldownUntil: modelCooldown.until } : {}),
    accountPlace: resolvedPlace,
    billingHold,
    ...(everyUseWaits(params.store, params.profileId) ? { everyUseWaits: true } : {}),
    extensionInstalled,
    ...(extensionHint ? { extensionHint } : {}),
    accountKind,
    keyless,
    chargedApart,
    ...(ownerBillingMode ? { ownerBillingMode } : {}),
  };
}

function evaluateAvailabilityInternal(
  query: AvailabilityQuery,
  deps?: EvaluateAvailabilityDeps,
  batchSnapshot?: BatchAvailabilitySnapshot,
): AvailabilityVerdict {
  const rawNow = query.now ?? deps?.now?.() ?? Date.now();
  const now = Number.isFinite(rawNow) ? rawNow : Date.now();
  const normalizedProvider = normalizeProviderIdForAuth(query.modelRef.provider);
  const canonicalKey = modelKey(normalizedProvider, query.modelRef.model);
  const rawKey = `${query.modelRef.provider.trim()}/${query.modelRef.model.trim()}`;

  const store = safeReadStore(deps);
  const disabledProviders =
    batchSnapshot?.disabledProviders ??
    resolveOperatorDisabledProviderIds(safeReadProviders(deps), normalizeProviderId);
  const providerDisabled = isProviderSwitchedOff(normalizedProvider, disabledProviders, normalizeProviderId);

  const ignoredKeys = safeReadIgnored(deps);
  const modelIgnored = keyMatches(ignoredKeys, canonicalKey, rawKey);
  const switches = safeReadSwitches(query.kind, deps);
  const modelSwitch = resolveModelSwitch(switches, canonicalKey, rawKey);

  let providerProfileIds: readonly string[];
  if (batchSnapshot) {
    providerProfileIds = batchSnapshot.providerProfileIdsByProvider.get(normalizedProvider) ?? [];
  } else {
    const collected: string[] = [];
    if (store?.profiles) {
      for (const [id, cred] of Object.entries(store.profiles)) {
        if (isManagedInfrastructureCredential(cred) || cred.type === "machine") {
          continue;
        }
        if (normalizeProviderIdForAuth(cred.provider) === normalizedProvider) {
          collected.push(id);
        }
      }
    }
    providerProfileIds = collected;
  }

  const requestedPoolId = query.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
  const pool = resolveActivePool({
    requestedPoolId,
    store,
    providerProfileIds,
    deps,
    batchSnapshot,
  });
  const poolCapabilityDisabled = pool.disabledKinds?.[query.kind] === true;

  const getAdapter = deps?.getAdapter ?? getVirtualAccountAdapter;
  const isExtensionInstalled = deps?.isExtensionInstalled ?? isProviderExtensionInstalled;
  const isModelRefused = deps?.isModelRefused ?? isModelRefusedByAccount;

  const candidatePairs: Array<{ profileId: string; inPool: boolean }> = query.profileId
    ? store?.profiles?.[query.profileId]
      ? [
          {
            profileId: query.profileId,
            inPool: pool.accountOrder.includes(query.profileId),
          },
        ]
      : []
    : query.allowedProfileIds !== undefined
      ? (() => {
          const allowedSet = new Set(query.allowedProfileIds.map((id) => id.trim()).filter(Boolean));
          if (allowedSet.size === 0) {
            return [];
          }
          const ordered = orderCandidateProfiles({
            pool,
            store,
            providerProfileIds: providerProfileIds.filter((id) => allowedSet.has(id)),
            deps,
          });
          return ordered;
        })()
      : orderCandidateProfiles({ pool, store, providerProfileIds, deps });

  const accounts: AvailabilityAccountInput[] = [];
  if (store) {
    for (const { profileId, inPool } of candidatePairs) {
      const built = buildAccountInput({
        store,
        profileId,
        inPool,
        normalizedProvider,
        query,
        now,
        getAdapter,
        isExtensionInstalled,
        hasCustomIsExtensionInstalled: deps?.isExtensionInstalled !== undefined,
        agentDisable: deps?.agentDisables?.[profileId],
        isModelRefused,
      });
      if (built) {
        accounts.push(built);
      }
    }
  }

  const providerFacts = curatedProviderBillingFacts(normalizedProvider);
  const defaultAccountKind = accountKindOf(providerFacts, undefined);

  return decideAvailabilityVerdict({
    query,
    modelKey: canonicalKey,
    modelLabel: deps?.modelLabel,
    poolName: pool.name,
    providerDisabled,
    poolCapabilityDisabled,
    modelIgnored,
    modelSwitch,
    accounts,
    defaultAccountKind,
    now,
  });
}

/**
 * Evaluate availability and eligibility for `(kind, modelRef, profileId?, poolId?, caller)`.
 * Reads only in-memory / point-queried state (zero full scans) and delegates all verdict
 * rules to `canon/availability-verdict.ts`.
 */
export function evaluateAvailability(query: AvailabilityQuery, deps?: EvaluateAvailabilityDeps): AvailabilityVerdict {
  return evaluateAvailabilityInternal(query, deps);
}

function indexProviderProfileIds(store: AuthProfileStore | null): Map<string, string[]> {
  const byProvider = new Map<string, string[]>();
  if (!store?.profiles) {
    return byProvider;
  }
  for (const [id, cred] of Object.entries(store.profiles)) {
    if (isManagedInfrastructureCredential(cred) || cred.type === "machine") {
      continue;
    }
    const normalized = normalizeProviderIdForAuth(cred.provider);
    const list = byProvider.get(normalized);
    if (list) {
      list.push(id);
    } else {
      byProvider.set(normalized, [id]);
    }
  }
  return byProvider;
}

/**
 * Create a single-pass batch evaluator for a fixed `(kind, poolId?, caller, now)` that
 * snapshots `store`, `providers`, `ignoredModelKeys`, `modelSwitches`, per-provider profile
 * indices, and the resolved pool once (call-local only, zero cross-call state) and reuses
 * them across every model row (used by `models.list` and `kindAccountFacts`).
 */
export function createBatchAvailabilityEvaluator(params: {
  kind: RoutingKind;
  poolId?: string;
  caller: AvailabilityQuery["caller"];
  now?: number;
  deps?: EvaluateAvailabilityDeps;
}): (
  modelRef: { provider: string; model: string },
  opts?: string | { modelLabel?: string; profileId?: string; allowedProfileIds?: readonly string[] },
) => AvailabilityVerdict {
  const now = params.now ?? params.deps?.now?.() ?? Date.now();
  const store = safeReadStore(params.deps);
  const providers = safeReadProviders(params.deps);
  const sharedDeps: EvaluateAvailabilityDeps = {
    ...params.deps,
    store,
    providers,
    ignoredModelKeys: safeReadIgnored(params.deps),
    modelSwitches: safeReadSwitches(params.kind, params.deps),
    now: () => now,
  };
  const batchSnapshot: BatchAvailabilitySnapshot = {
    disabledProviders: resolveOperatorDisabledProviderIds(providers, normalizeProviderId),
    providerProfileIdsByProvider: indexProviderProfileIds(store),
    readPoolResultById: new Map(),
  };
  return (modelRef, opts) => {
    const modelLabel = typeof opts === "string" ? opts : opts?.modelLabel;
    const profileId = typeof opts === "string" ? undefined : opts?.profileId;
    const allowedProfileIds = typeof opts === "string" ? undefined : opts?.allowedProfileIds;
    return evaluateAvailabilityInternal(
      {
        kind: params.kind,
        modelRef,
        ...(profileId ? { profileId } : {}),
        ...(allowedProfileIds !== undefined ? { allowedProfileIds } : {}),
        ...(params.poolId ? { poolId: params.poolId } : {}),
        caller: params.caller,
        now,
      },
      {
        ...sharedDeps,
        ...(modelLabel ? { modelLabel } : {}),
      },
      batchSnapshot,
    );
  };
}
