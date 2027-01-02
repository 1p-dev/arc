/**
 * Generic `VirtualAccountAdapter` account reconciler (`syncAdapterAccounts`) and
 * disconnect/connection helpers (D-1203, 01-adapter-and-accounts.md §2).
 *
 * Replaces `router-derived.ts` + `router-derived-sync.ts` with one adapter-agnostic
 * reconciler:
 * - Calls `adapter.listAccounts(conn)` through the `VirtualAccountAdapter` registry
 *   and reconciles `<upstreamProvider>:via:<adapter>:<prefix>` profiles in `auth-profiles.json`.
 * - Matches by `via.ref` (`auth_index`) so an account reporting 0 models stays in the store
 *   with `display.status: "not_serving"`, preserving custom name, pool positions, billing,
 *   Used-for switches, Turn-off state, and usage stats.
 * - Routes new accounts through `writeNewAccountPlacements` (`holdBillingUses: true`) and
 *   appends them to `Default Pool` in `routing.db` (never reordering existing accounts).
 * - Places the parent connection's unpinned profile (`cliproxy:default`) `not_routable` by
 *   default once >= 1 individual virtual account is synced.
 * - Zero full scans of per-agent `sessions.db`: vanished accounts are cleaned from `account_pools`
 *   and `harnessPool:*` in `routing.db`, while active sessions reconcile lazily on point reads.
 */

import { carryForwardOperatorMetadata, OPERATOR_AUTHORED_METADATA_KEYS } from "../../canon/account-name.js";
import type { RoutableKind } from "../../canon/account-routability.js";
import {
  ACCOUNT_USE_STORE_KEY_LIST,
  type AccountUseSetting,
  type AccountUseStoreKey,
} from "../../canon/account-use.js";
import { parseVirtualAccountProfileId } from "../../canon/provider-account-subject.js";
import { normalizeRouterUpstreamRootUrl, readRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { guardRouterManagementFetch } from "../../gateway/router-panel/management-hold.js";
import { resolveRouterManagementUsageKey } from "../../gateway/router-panel/usage-key.js";
import { clearSignedOutUsageHold } from "../../infra/provider-usage.orchestrator.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { emitCatalogChanged } from "../providers/events.js";
import type { RouterManagementView } from "../providers/router-provider.types.js";
import {
  clearRouterSyncFailure,
  recordRouterSyncFailure,
  routerSyncFailureOf,
} from "../providers/router-sync-failure.js";
import { getProvider, type ProviderRecord } from "../providers/store.js";
import {
  getVirtualAccountAdapter,
  isValidAdapterPrefix,
  setAdapterSnapshots,
  setAdapterSyncRefusals,
  virtualAccountProfileId,
  type AdapterAccountListing,
  type AdapterConnectionContext,
  type AdapterSyncRefusalReason,
  type VirtualAccountAdapter,
  type VirtualAccountDisplay,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import { setVirtualAccountModelEfforts } from "../providers/virtual-account-models.js";
import {
  readMigratedModelRefs,
  readMigratedProfiles,
  writeMigratedModelRefs,
  writeMigratedProfiles,
} from "../routing/migration-redirects.js";
import { plainConnectionServes } from "../routing/plain-connection-serves.js";
import {
  placeNewlySyncedRouterCopies,
  rememberVanishedRouterCopyPools,
  restoreVanishedRouterCopyPools,
  vanishedRouterCopyEmailScopeKey,
  type PoolMemberCandidate,
  type VanishedRouterCopyRef,
} from "../routing/pool-membership.js";
import {
  removeProfilesFromAccountPools,
  rewriteProfilesInAccountPools,
  rewriteStrategyModelsInAccountPools,
} from "../routing/pools-store.js";
import {
  forgetRemovedAccounts,
  readAdapterAccountHighWater,
  readPendingRouterDrops,
  readRemovedAccounts,
  reconcilePendingRouterDrops,
  recordAdapterAccountHighWater,
  routerAccountIdentityHash,
} from "../routing/removed-accounts.js";
import {
  openRoutingStoreHandle,
  readRoutingTable,
  retargetRoutingReferences,
  type RoutingReferenceRewrite,
} from "../routing/store.js";
import {
  applySavedChoicesConfigRewrite,
  buildMigratedModelRefPlan,
  buildSavedChoicesRoutingRewrite,
  modelRefsOfProviders,
  planHasAccountsOf,
  profileRefsOfRouters,
  rewriteHarnessAgentsSavedChoices,
  rewriteMigratedModelChain,
} from "./migrate-saved-choices.js";
import {
  clearPendingSavedChoicesRepair,
  finishRoutersTurnedBackOn,
  hasLegacyRouterDerivedLink,
  hasLegacyRouterDerivedMarker,
  hasLegacyRouterDerivedProfiles,
  hasPendingSavedChoicesRepair,
  isSavedChoicesRepairPendingNow,
  listLegacyRouterDerivedProfiles,
  migrateVirtualAccountsIfNeeded,
  placeConnectionUnpinnedOffByDefault,
  pooledAccounts,
  snapshotsFromRouterManagementView,
  type SnapshotEvidenceSource,
  type VirtualAccountMigrationResult,
} from "./migrate-virtual-accounts.js";
import { writeNewAccountPlacements } from "./routability.js";
import { retireRouterLeftovers } from "./router-leftovers.js";
import { dropRouterSwitchOffNotice, saveRouterSwitchOffChanges } from "./router-switch-off.js";
import { ensureAuthProfileStore, loadAuthProfileStoreForAgent, updateAuthProfileStoreWithLock } from "./store.js";
import type { ApiKeyCredential, AuthProfileCredential, AuthProfileStore, VirtualAccountCredential } from "./types.js";
import { liftVendorSuspensionDisable } from "./usage.js";
import { isVirtualAccountCredential, parseAccountKind } from "./virtual-account-fields.js";

const log = createSubsystemLogger("adapter-sync");

/**
 * The refusals each connection last logged, so a standing one (a direct sign-in holding a router
 * account's id, which stays so on purpose) is logged when it starts and when it ends, not on every
 * sync. Keyed by the connection; reset by `resetAdapterSyncRefusalLogForTests`.
 */
const loggedRefusals = new Map<string, Set<string>>();

/** The lines to log for this sync's refusals: new ones, and the ones that have ended. */
export function refusalLinesToLog(connection: string, refused: readonly AdapterSyncRefusal[]): string[] {
  const now = new Set(refused.map((r) => `${r.profileId} (${r.reason})`));
  const before = loggedRefusals.get(connection) ?? new Set<string>();
  const lines: string[] = [];
  for (const key of now) {
    if (!before.has(key)) {
      lines.push(
        key.endsWith("(hand-made-profile)")
          ? `virtual account refused ${key}: a direct sign-in holds this id; the router's account stays unused until it is removed`
          : `virtual account refused ${key}`,
      );
    }
  }
  for (const key of before) {
    if (!now.has(key)) {
      lines.push(`virtual account no longer refused ${key}`);
    }
  }
  if (now.size > 0) {
    loggedRefusals.set(connection, now);
  } else {
    loggedRefusals.delete(connection);
  }
  return lines;
}

/** Test isolation only. */
export function resetAdapterSyncRefusalLogForTests(): void {
  loggedRefusals.clear();
}

const DEFAULT_ADAPTER_SYNC_TIMEOUT_MS = 15_000;
const RESERVED_PREFIXES = new Set(["default"]);
const VIRTUAL_SLOT_NUMBER_RE = /^a([1-9]\d*)$/i;

/**
 * True when a removed `:via:` profile id cannot be claimed by an incoming account:
 * only a matching routerRoot + via.ref identity hash allows the same account to return
 * to its original slot; removals recorded without an identity fail closed.
 */
function isRemovedSlotBlockedForIdentity(
  profileId: string,
  removed: ReadonlyMap<string, { identityHash?: string }>,
  incomingHash: string | undefined,
): boolean {
  const row = removed.get(profileId);
  if (!row) {
    return false;
  }
  return !(row.identityHash && incomingHash && row.identityHash === incomingHash);
}

/**
 * Find a free removed `:via:` slot for the same upstream provider and adapter whose recorded
 * identity hash matches `incomingHash` so a returning account reclaims its previous slot
 * (even when that slot was allocated as a fresh number such as `a2`).
 */
function findMatchingRemovedSlotForIdentity(params: {
  upstreamProvider: string;
  adapterId: string;
  incomingHash: string | undefined;
  removed: ReadonlyMap<string, { identityHash?: string }>;
  storeProfiles: Readonly<Record<string, unknown>>;
  plannedTargetIds: ReadonlySet<string>;
}): string | undefined {
  if (!params.incomingHash) {
    return undefined;
  }
  for (const [profileId, row] of params.removed.entries()) {
    if (row.identityHash !== params.incomingHash) {
      continue;
    }
    const parsed = parseVirtualAccountProfileId(profileId);
    if (
      !parsed ||
      normalizeProviderIdForAuth(parsed.provider) !== params.upstreamProvider ||
      parsed.adapter.toLowerCase() !== params.adapterId
    ) {
      continue;
    }
    if (!Object.hasOwn(params.storeProfiles, profileId) && !params.plannedTargetIds.has(profileId)) {
      return profileId;
    }
  }
  return undefined;
}

/**
 * Allocate the next free Arc virtual profile id (`<upstream>:via:<adapter>:a<n>`) for an
 * incoming router account whose wire prefix collides with a removed slot, without changing
 * its wire `via.prefix`. Always starts strictly above the highest known number across stored
 * profiles, live prefixes, removal records, saved counter, and the adapter high-water mark
 * so unrecorded gaps are never filled.
 */
function allocateFreshVirtualProfileId(params: {
  upstreamProvider: string;
  adapterId: string;
  storeProfiles: Readonly<Record<string, unknown>>;
  plannedTargetIds: ReadonlySet<string>;
  livePrefixCounts: ReadonlyMap<string, number>;
  removed: ReadonlyMap<string, { identityHash?: string }>;
  minNextNumber?: number;
}): string {
  const usedNumbers = new Set<number>();
  const usedPrefixes = new Set<string>(RESERVED_PREFIXES);
  let maxUsedNumber = 0;
  const recordPrefix = (raw: string | undefined) => {
    const p = raw?.trim().toLowerCase();
    if (!p) {
      return;
    }
    usedPrefixes.add(p);
    const m = VIRTUAL_SLOT_NUMBER_RE.exec(p);
    if (m?.[1]) {
      const num = Number(m[1]);
      usedNumbers.add(num);
      if (num > maxUsedNumber) {
        maxUsedNumber = num;
      }
    }
  };
  for (const id of Object.keys(params.storeProfiles)) {
    const parsed = parseVirtualAccountProfileId(id);
    if (parsed && parsed.adapter.toLowerCase() === params.adapterId) {
      recordPrefix(parsed.prefix);
    }
  }
  for (const id of params.plannedTargetIds) {
    const parsed = parseVirtualAccountProfileId(id);
    if (parsed && parsed.adapter.toLowerCase() === params.adapterId) {
      recordPrefix(parsed.prefix);
    }
  }
  for (const livePrefix of params.livePrefixCounts.keys()) {
    recordPrefix(livePrefix);
  }
  for (const id of params.removed.keys()) {
    const parsed = parseVirtualAccountProfileId(id);
    if (parsed && parsed.adapter.toLowerCase() === params.adapterId) {
      recordPrefix(parsed.prefix);
    }
  }
  let next = Math.max(1, maxUsedNumber + 1, Math.floor(params.minNextNumber ?? 1));
  while (true) {
    while (usedNumbers.has(next) || usedPrefixes.has(`a${next}`)) {
      next += 1;
    }
    const candidate = virtualAccountProfileId(params.upstreamProvider, params.adapterId, `a${next}`);
    if (
      !Object.hasOwn(params.storeProfiles, candidate) &&
      !params.plannedTargetIds.has(candidate) &&
      !params.removed.has(candidate)
    ) {
      return candidate;
    }
    next += 1;
  }
}

/** The parent connection profile id for a virtual or legacy router-derived account, or undefined. */
export function virtualAccountConnectionOf(stored: AuthProfileCredential | undefined): string | undefined {
  if (!stored) {
    return undefined;
  }
  if (isVirtualAccountCredential(stored)) {
    return stored.via.connectionProfileId;
  }
  const from = stored.metadata?.routerDerivedFrom;
  return typeof from === "string" && from.trim() ? from.trim() : undefined;
}

/** True when `profileId` is a synced virtual account (`via`) or legacy router-derived profile. */
export function isVirtualOrRouterDerivedProfile(
  profiles: Record<string, unknown> | undefined,
  profileId: string,
): boolean {
  if (!profiles || !Object.hasOwn(profiles, profileId)) {
    return false;
  }
  const entry = profiles[profileId] as AuthProfileCredential | undefined;
  if (isVirtualAccountCredential(entry)) {
    return true;
  }
  return hasLegacyRouterDerivedLink(profiles, profileId);
}

/** All synced virtual accounts (and any unmigrated legacy derived accounts) tied to `connectionProfileId`. */
export function virtualAccountProfilesOf(store: AuthProfileStore, connectionProfileId: string): string[] {
  const target = connectionProfileId.trim();
  if (!target) {
    return [];
  }
  const profiles = store.profiles ?? {};
  const out: string[] = [];
  for (const [profileId, credential] of Object.entries(profiles)) {
    if (isVirtualAccountCredential(credential) && credential.via.connectionProfileId === target) {
      out.push(profileId);
      continue;
    }
    if (
      virtualAccountConnectionOf(credential) === target &&
      hasLegacyRouterDerivedLink(profiles as Record<string, unknown>, profileId)
    ) {
      out.push(profileId);
    }
  }
  return out;
}

/**
 * Resolve the connection's own `api_key` profile id for `provider` (excluding virtual `via`
 * accounts, legacy derived accounts, and `excludeIds`).
 */
export function adapterConnectionProfileId(
  store: AuthProfileStore,
  provider: string,
  excludeIds: ReadonlySet<string> = new Set(),
): string | undefined {
  const providerKey = normalizeProviderIdForAuth(provider);
  const profiles = store.profiles ?? {};
  const own = Object.entries(profiles).filter(
    ([profileId, credential]) =>
      normalizeProviderIdForAuth(credential.provider) === providerKey &&
      credential.type === "api_key" &&
      !isVirtualAccountCredential(credential) &&
      !hasLegacyRouterDerivedMarker(credential) &&
      !excludeIds.has(profileId),
  );
  if (own.length === 1) {
    return own[0]?.[0];
  }
  const candidates = new Set(own.map(([profileId]) => profileId));
  const pointedAt = new Set<string>();
  for (const credential of Object.values(profiles)) {
    const connId = virtualAccountConnectionOf(credential);
    if (connId && candidates.has(connId)) {
      pointedAt.add(connId);
    }
  }
  if (pointedAt.size === 1) {
    return [...pointedAt][0];
  }
  const named = `${providerKey}:default`;
  return pointedAt.size === 0 && candidates.has(named) ? named : undefined;
}

export type AdapterSyncRefusal = {
  profileId: string;
  /** Stable adapter-side account handle (`auth_index`) when known. */
  ref?: string;
  reason: AdapterSyncRefusalReason;
};

export type AdapterAccountsSyncResult = {
  adapterId: string;
  connectionProfileId?: string;
  added: string[];
  updated: string[];
  removed: string[];
  refused: AdapterSyncRefusal[];
  unpinnedDefaultOff: boolean;
};

export type AppliedAdapterAccounts = AdapterAccountsSyncResult & {
  changed: boolean;
  renamedProfiles: Record<string, string>;
  /** Per updated profile, the fields that changed, by name only (`rename` for a moved slot). */
  updatedFields: Record<string, string[]>;
};

function sameKeyRef(a: ApiKeyCredential["keyRef"], b: ApiKeyCredential["keyRef"]): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** One string per list that ignores its order: the router lists an account's models in no fixed order. */
function unorderedList(list: readonly string[] | undefined): string {
  return JSON.stringify([...(list ?? [])].toSorted());
}

/**
 * The fields that differ between the stored credential and the synced one, by name only (their values can carry model
 * ids and metadata). Empty when nothing the pickers list changed. Order within `servedModels` and `servedKinds` is not
 * a change. Exported for tests.
 */
export function changedVirtualCredentialFields(a: ApiKeyCredential, b: VirtualAccountCredential): string[] {
  const stripOp = (meta: Record<string, string> | undefined) => {
    const out: Record<string, string> = { ...meta };
    for (const key of OPERATOR_AUTHORED_METADATA_KEYS) {
      delete out[key];
    }
    return out;
  };
  const checks: Array<[string, boolean]> = [
    ["provider", a.provider !== b.provider],
    ["keyRef", !sameKeyRef(a.keyRef, b.keyRef)],
    ["accountKind", a.accountKind !== b.accountKind],
    ["servedModels", unorderedList(a.servedModels) !== unorderedList(b.servedModels)],
    ["servedKinds", unorderedList(a.servedKinds) !== unorderedList(b.servedKinds)],
    ["wireModelIds", JSON.stringify(a.wireModelIds ?? null) !== JSON.stringify(b.wireModelIds ?? null)],
    ["display", JSON.stringify(a.display ?? null) !== JSON.stringify(b.display ?? null)],
    ["via", JSON.stringify(a.via ?? null) !== JSON.stringify(b.via)],
    ["metadata", JSON.stringify(stripOp(a.metadata)) !== JSON.stringify(stripOp(b.metadata))],
  ];
  return checks.filter(([, differs]) => differs).map(([field]) => field);
}

/**
 * One line per counted account change, saved: these are what make discovery rebuild the model catalogue
 * (`discovery changed reason=accounts`), so each names its profile and, for an update, which fields changed. Field
 * names only, never values.
 */
export function changeLinesToLog(result: AppliedAdapterAccounts): string[] {
  const lines = result.updated.map(
    (profileId) =>
      `virtual account updated profile=${profileId} fields=${(result.updatedFields[profileId] ?? []).join(",") || "-"}`,
  );
  if (result.added.length > 0 || result.removed.length > 0 || result.unpinnedDefaultOff) {
    lines.push(
      `virtual accounts changed added=${result.added.join(",") || "-"} removed=${result.removed.join(",") || "-"} unpinnedDefaultOff=${result.unpinnedDefaultOff}`,
    );
  }
  return lines;
}

function clearPerProfileStoreState(store: AuthProfileStore, profileId: string): void {
  if (store.accountPlace) {
    delete store.accountPlace[profileId];
  }
  if (store.accountKindPlaces) {
    delete store.accountKindPlaces[profileId];
  }
  if (store.accountYes) {
    delete store.accountYes[profileId];
  }
  for (const key of ACCOUNT_USE_STORE_KEY_LIST) {
    delete store[key]?.[profileId];
  }
  if (store.operatorDisabled) {
    delete store.operatorDisabled[profileId];
  }
  if (store.ownerBilling) {
    delete store.ownerBilling[profileId];
  }
  if (store.usageStats) {
    delete store.usageStats[profileId];
  }
  const storeWithAccounts = store as AuthProfileStore & { accounts?: Record<string, unknown> };
  if (storeWithAccounts.accounts) {
    delete storeWithAccounts.accounts[profileId];
  }
}

type CapturedPerProfileState = {
  accountPlace?: NonNullable<AuthProfileStore["accountPlace"]>[string];
  accountKindPlaces?: NonNullable<AuthProfileStore["accountKindPlaces"]>[string];
  accountYes?: NonNullable<AuthProfileStore["accountYes"]>[string];
  agentUse?: NonNullable<AuthProfileStore["agentUse"]>[string];
  /** The other account-use switches ("Use in Arc", unattended, others), by store key. */
  accountUses?: Partial<Record<AccountUseStoreKey, AccountUseSetting>>;
  operatorDisabled?: NonNullable<AuthProfileStore["operatorDisabled"]>[string];
  ownerBilling?: NonNullable<AuthProfileStore["ownerBilling"]>[string];
  usageStats?: NonNullable<AuthProfileStore["usageStats"]>[string];
  account?: unknown;
};

/** Every account-use switch set on this account but agent use (captured on its own), by store key. */
function captureAccountUses(store: AuthProfileStore, profileId: string): Pick<CapturedPerProfileState, "accountUses"> {
  const accountUses: Partial<Record<AccountUseStoreKey, AccountUseSetting>> = {};
  for (const key of ACCOUNT_USE_STORE_KEY_LIST) {
    const setting = store[key]?.[profileId];
    if (key !== "agentUse" && setting !== undefined) {
      accountUses[key] = structuredClone(setting);
    }
  }
  return Object.keys(accountUses).length > 0 ? { accountUses } : {};
}

function capturePerProfileStoreState(store: AuthProfileStore, profileId: string): CapturedPerProfileState {
  const storeWithAccounts = store as AuthProfileStore & { accounts?: Record<string, unknown> };
  return {
    ...(store.accountPlace?.[profileId] !== undefined ? { accountPlace: store.accountPlace[profileId] } : {}),
    ...(store.accountKindPlaces?.[profileId] !== undefined
      ? { accountKindPlaces: structuredClone(store.accountKindPlaces[profileId]) }
      : {}),
    ...(store.accountYes?.[profileId] !== undefined
      ? { accountYes: structuredClone(store.accountYes[profileId]) }
      : {}),
    ...(store.agentUse?.[profileId] !== undefined ? { agentUse: structuredClone(store.agentUse[profileId]) } : {}),
    ...captureAccountUses(store, profileId),
    ...(store.operatorDisabled?.[profileId] !== undefined
      ? { operatorDisabled: structuredClone(store.operatorDisabled[profileId]) }
      : {}),
    ...(store.ownerBilling?.[profileId] !== undefined
      ? { ownerBilling: structuredClone(store.ownerBilling[profileId]) }
      : {}),
    ...(store.usageStats?.[profileId] !== undefined
      ? { usageStats: structuredClone(store.usageStats[profileId]) }
      : {}),
    ...(storeWithAccounts.accounts?.[profileId] !== undefined
      ? { account: structuredClone(storeWithAccounts.accounts[profileId]) }
      : {}),
  };
}

function restorePerProfileStoreState(
  store: AuthProfileStore,
  profileId: string,
  captured: CapturedPerProfileState,
): void {
  clearPerProfileStoreState(store, profileId);
  if (captured.accountPlace !== undefined) {
    store.accountPlace = { ...store.accountPlace, [profileId]: captured.accountPlace };
  }
  if (captured.accountKindPlaces !== undefined) {
    store.accountKindPlaces = { ...store.accountKindPlaces, [profileId]: structuredClone(captured.accountKindPlaces) };
  }
  if (captured.accountYes !== undefined) {
    store.accountYes = { ...store.accountYes, [profileId]: structuredClone(captured.accountYes) };
  }
  if (captured.agentUse !== undefined) {
    store.agentUse = { ...store.agentUse, [profileId]: structuredClone(captured.agentUse) };
  }
  for (const [key, setting] of Object.entries(captured.accountUses ?? {}) as Array<
    [AccountUseStoreKey, AccountUseSetting]
  >) {
    store[key] = { ...store[key], [profileId]: structuredClone(setting) };
  }
  if (captured.operatorDisabled !== undefined) {
    store.operatorDisabled = { ...store.operatorDisabled, [profileId]: structuredClone(captured.operatorDisabled) };
  }
  if (captured.ownerBilling !== undefined) {
    store.ownerBilling = { ...store.ownerBilling, [profileId]: structuredClone(captured.ownerBilling) };
  }
  if (captured.usageStats !== undefined) {
    store.usageStats = { ...store.usageStats, [profileId]: structuredClone(captured.usageStats) };
  }
  if (captured.account !== undefined) {
    const storeWithAccounts = store as AuthProfileStore & { accounts?: Record<string, unknown> };
    storeWithAccounts.accounts = { ...storeWithAccounts.accounts, [profileId]: structuredClone(captured.account) };
  }
}

/** Filter out cyclic or still-live source IDs before persisting `migrated_profiles` redirects. */
function filterAcyclicRedirectsForStore(
  renamed: Readonly<Record<string, string>>,
  liveProfiles: Readonly<Record<string, AuthProfileCredential>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  const maxHops = Object.keys(renamed).length + 1;
  for (const [from, to] of Object.entries(renamed)) {
    if (!from || !to || from === to) {
      continue;
    }
    // Never redirect a profile ID that is still a live account (e.g. a1 <-> a2 prefix swap).
    if (liveProfiles && Object.hasOwn(liveProfiles, from)) {
      continue;
    }
    let cur: string | undefined = to;
    let cyclic = false;
    for (let hop = 0; hop < maxHops && cur; hop += 1) {
      if (cur === from) {
        cyclic = true;
        break;
      }
      cur = renamed[cur];
    }
    if (!cyclic) {
      out[from] = to;
    }
  }
  return out;
}

function pruneUnservedVirtualKindPlaces(
  store: AuthProfileStore,
  profileId: string,
  servedKinds: readonly RoutableKind[],
): boolean {
  const record = store.accountKindPlaces?.[profileId];
  if (!record?.places) {
    return false;
  }
  const servedSet = new Set<string>(servedKinds);
  let pruned = false;
  for (const kind of Object.keys(record.places)) {
    if (!servedSet.has(kind)) {
      delete record.places[kind as keyof typeof record.places];
      pruned = true;
    }
  }
  return pruned;
}

function removeOrphanedVirtualAccounts(
  store: AuthProfileStore,
  adapterId: string,
  result: AdapterAccountsSyncResult,
): void {
  const normalizedAdapter = adapterId.trim().toLowerCase();
  for (const [profileId, stored] of Object.entries(store.profiles)) {
    if (!isVirtualAccountCredential(stored)) {
      continue;
    }
    if (stored.via.adapter.trim().toLowerCase() !== normalizedAdapter) {
      continue;
    }
    const parent = store.profiles[stored.via.connectionProfileId];
    if (!parent || parent.type !== "api_key") {
      delete store.profiles[profileId];
      const storeWithAccounts = store as AuthProfileStore & { accounts?: Record<string, unknown> };
      if (storeWithAccounts.accounts) {
        delete storeWithAccounts.accounts[profileId];
      }
      result.removed.push(profileId);
    }
  }
}

/**
 * Reconciles one `VirtualAccountAdapter` connection's virtual accounts into `store.profiles`,
 * reading `removed_accounts` and advancing `adapterAccountHighWater` in `routing.db`.
 * Runs inside `updateAuthProfileStoreWithLock`.
 */
export function applyAdapterAccountsToStore(
  store: AuthProfileStore,
  params: {
    adapterId: string;
    provider: string;
    connectionProfileId?: string;
    /** Normalized upstream root URL of the router connection, used to verify returning account identity. */
    routerRoot?: string;
    /** Saved router panel counter (`nextAccountNumber`), used as a floor when allocating fresh slots. */
    minNextAccountNumber?: number;
    /** When false, routing.db could not be opened so new virtual accounts are skipped rather than risking slot reuse. */
    routingStoreAvailable?: boolean;
    snapshots: readonly VirtualAccountSnapshot[];
    now?: number;
  },
): AppliedAdapterAccounts {
  const adapterId = params.adapterId.trim().toLowerCase();
  const result: AppliedAdapterAccounts = {
    adapterId,
    added: [],
    updated: [],
    removed: [],
    refused: [],
    unpinnedDefaultOff: false,
    updatedFields: {},
    changed: false,
    renamedProfiles: {},
  };
  store.profiles ??= {};

  removeOrphanedVirtualAccounts(store, adapterId, result);

  const connectionProfileId = params.connectionProfileId?.trim() || adapterConnectionProfileId(store, params.provider);
  const connection = connectionProfileId ? store.profiles[connectionProfileId] : undefined;
  if (!connectionProfileId || connection?.type !== "api_key" || !connection.keyRef) {
    result.changed = result.removed.length > 0;
    for (const snap of params.snapshots) {
      if (snap.prefix) {
        result.refused.push({
          profileId: virtualAccountProfileId(snap.provider, adapterId, snap.prefix),
          reason: "no-connection-key",
        });
      }
    }
    return result;
  }
  result.connectionProfileId = connectionProfileId;

  // Phase 1 (snapshot & plan, zero store mutations):
  // Index existing virtual accounts belonging to this connection by `via.ref` AND snapshot each
  // profile's per-profile state up front so prefix swaps (`a1 <-> a2`) or multi-account moves
  // never overwrite or cross-contaminate consent/billing regardless of snapshot enumeration order.
  const existingByRef = new Map<
    string,
    { profileId: string; credential: VirtualAccountCredential; state: CapturedPerProfileState }
  >();
  const initialOwnedProfileIds = new Set<string>();
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (
      isVirtualAccountCredential(credential) &&
      credential.via.adapter.trim().toLowerCase() === adapterId &&
      credential.via.connectionProfileId === connectionProfileId
    ) {
      initialOwnedProfileIds.add(profileId);
      existingByRef.set(credential.via.ref, {
        profileId,
        credential,
        state: capturePerProfileStoreState(store, profileId),
      });
    }
  }

  // Count live prefixes across listed snapshots to avoid prefix collisions.
  const livePrefixCounts = new Map<string, number>();
  for (const snap of params.snapshots) {
    const p = snap.prefix?.trim();
    if (p) {
      livePrefixCounts.set(p, (livePrefixCounts.get(p) ?? 0) + 1);
    }
  }

  type PlannedAccount =
    | {
        kind: "add";
        targetProfileId: string;
        nextCred: VirtualAccountCredential;
        servedModelsLength: number;
      }
    | {
        kind: "keep";
        targetProfileId: string;
        prevCred: VirtualAccountCredential;
        mergedCred: VirtualAccountCredential;
        nextCred: VirtualAccountCredential;
        servedModelsLength: number;
        wasOffUpstream: boolean;
      }
    | {
        kind: "rename";
        prevProfileId: string;
        targetProfileId: string;
        mergedCred: VirtualAccountCredential;
        nextCred: VirtualAccountCredential;
        state: CapturedPerProfileState;
        servedModelsLength: number;
        wasOffUpstream: boolean;
      };

  const planned: PlannedAccount[] = [];
  const plannedTargetIds = new Set<string>();
  const stayingInPlaceIds = new Set<string>();
  const keptProfileIds = new Set<string>();
  const liveSnapshotRefs = new Set<string>();
  for (const snap of params.snapshots) {
    const trimmedRef = snap.ref.trim();
    if (trimmedRef) {
      liveSnapshotRefs.add(trimmedRef);
    }
  }
  const removedAccounts = new Map<string, { identityHash?: string }>(readPendingRouterDrops());
  for (const [id, row] of readRemovedAccounts()) {
    removedAccounts.set(id, row);
  }
  const providerRowForSync = (() => {
    try {
      return getProvider(params.provider);
    } catch {
      return undefined;
    }
  })();
  const resolvedRouterRoot = params.routerRoot ?? normalizeRouterUpstreamRootUrl(providerRowForSync?.baseUrl);
  const savedCounter =
    params.minNextAccountNumber ?? readRouterPanelMeta(providerRowForSync?.meta)?.nextAccountNumber ?? 1;
  const minFreshNextNumber = Math.max(1, Math.floor(savedCounter), readAdapterAccountHighWater(adapterId) + 1);
  const allowNewAccounts = params.routingStoreAvailable !== false;
  let prunedPlaces = false;
  let syncedCount = 0;
  let maxObservedSlotNumber = 0;
  const noteObservedSlot = (slotProfileId: string, wirePrefix: string) => {
    for (const candidatePrefix of [parseVirtualAccountProfileId(slotProfileId)?.prefix, wirePrefix]) {
      const m = candidatePrefix ? VIRTUAL_SLOT_NUMBER_RE.exec(candidatePrefix.trim()) : null;
      if (m?.[1]) {
        const num = Number(m[1]);
        if (num > maxObservedSlotNumber) {
          maxObservedSlotNumber = num;
        }
      }
    }
  };

  for (const snap of params.snapshots) {
    const ref = snap.ref.trim();
    const upstreamProvider = normalizeProviderIdForAuth(snap.provider);
    if (!ref || !upstreamProvider) {
      continue;
    }

    const existingMatch = existingByRef.get(ref);
    if (
      !allowNewAccounts &&
      (!existingMatch || normalizeProviderIdForAuth(existingMatch.credential.provider) !== upstreamProvider)
    ) {
      continue;
    }
    const livePrefix = snap.prefix?.trim();
    const carriedPrefix =
      !livePrefix && snap.servedModels.length === 0 ? existingMatch?.credential.via.prefix : undefined;
    const prefix =
      livePrefix && livePrefixCounts.get(livePrefix) === 1
        ? livePrefix
        : carriedPrefix && !livePrefixCounts.has(carriedPrefix)
          ? carriedPrefix
          : undefined;

    if (!prefix || !isValidAdapterPrefix(prefix) || RESERVED_PREFIXES.has(prefix)) {
      if (livePrefix) {
        result.refused.push({
          profileId: virtualAccountProfileId(upstreamProvider, adapterId, livePrefix),
          reason: "invalid-snapshot",
        });
      }
      continue;
    }

    const preferredProfileId = virtualAccountProfileId(upstreamProvider, adapterId, prefix);
    const incomingIdentityHash = routerAccountIdentityHash(resolvedRouterRoot, ref);
    const isLiveInSlot = (slotId: string): boolean =>
      existingMatch !== undefined &&
      existingMatch.profileId === slotId &&
      normalizeProviderIdForAuth(existingMatch.credential.provider) === upstreamProvider;
    const existingAtPreferred = store.profiles[preferredProfileId];
    const preferredHeldByRemappedAccount =
      isVirtualAccountCredential(existingAtPreferred) &&
      initialOwnedProfileIds.has(preferredProfileId) &&
      existingAtPreferred.via.ref !== ref &&
      liveSnapshotRefs.has(existingAtPreferred.via.ref) &&
      parseVirtualAccountProfileId(preferredProfileId)?.prefix !== existingAtPreferred.via.prefix;

    let targetProfileId: string;
    if (!allowNewAccounts && existingMatch) {
      // Without routing.db, removed_accounts cannot be read; keep existing accounts in their current slot.
      targetProfileId = existingMatch.profileId;
    } else {
      // A returning account (no live match yet) first reclaims any free removed slot whose
      // identity hash matches, even when that slot was previously allocated as a fresh number.
      const matchedRemovedSlot = !existingMatch
        ? findMatchingRemovedSlotForIdentity({
            upstreamProvider,
            adapterId,
            incomingHash: incomingIdentityHash,
            removed: removedAccounts,
            storeProfiles: store.profiles,
            plannedTargetIds,
          })
        : undefined;

      targetProfileId = matchedRemovedSlot ?? preferredProfileId;
      if (
        !matchedRemovedSlot &&
        ((!isLiveInSlot(preferredProfileId) &&
          isRemovedSlotBlockedForIdentity(preferredProfileId, removedAccounts, incomingIdentityHash)) ||
          preferredHeldByRemappedAccount ||
          plannedTargetIds.has(preferredProfileId))
      ) {
        const canKeepExistingSlot =
          existingMatch !== undefined &&
          normalizeProviderIdForAuth(existingMatch.credential.provider) === upstreamProvider &&
          (isLiveInSlot(existingMatch.profileId) ||
            !isRemovedSlotBlockedForIdentity(existingMatch.profileId, removedAccounts, incomingIdentityHash)) &&
          !plannedTargetIds.has(existingMatch.profileId);
        targetProfileId = canKeepExistingSlot
          ? existingMatch.profileId
          : allocateFreshVirtualProfileId({
              upstreamProvider,
              adapterId,
              storeProfiles: store.profiles,
              plannedTargetIds,
              livePrefixCounts,
              removed: removedAccounts,
              minNextNumber: minFreshNextNumber,
            });
      }
    }
    const existingAtTarget = store.profiles[targetProfileId];
    if (existingAtTarget && !initialOwnedProfileIds.has(targetProfileId)) {
      result.refused.push({ profileId: targetProfileId, ref, reason: "hand-made-profile" });
      continue;
    }
    if (plannedTargetIds.has(targetProfileId)) {
      result.refused.push({ profileId: targetProfileId, reason: "invalid-snapshot" });
      continue;
    }
    noteObservedSlot(targetProfileId, prefix);

    const prevCred = existingMatch?.credential;
    const preservePriorModels = Boolean(
      snap.modelListUnreadable &&
      prevCred &&
      snap.display?.status !== "disabled_upstream" &&
      snap.display?.status !== "sign_in_failed",
    );
    const effectiveServedModels = preservePriorModels ? [...prevCred!.servedModels] : [...snap.servedModels];
    const effectiveWireModelIds = preservePriorModels
      ? prevCred!.wireModelIds && Object.keys(prevCred!.wireModelIds).length > 0
        ? { ...prevCred!.wireModelIds }
        : undefined
      : snap.wireModelIds && Object.keys(snap.wireModelIds).length > 0
        ? { ...snap.wireModelIds }
        : undefined;

    const display: VirtualAccountDisplay | undefined = (() => {
      const base = snap.display ? { ...snap.display } : {};
      if (preservePriorModels && effectiveServedModels.length > 0 && base.status === "not_serving") {
        base.status = "active";
      } else if (effectiveServedModels.length === 0 && (!base.status || base.status === "active")) {
        base.status = "not_serving";
      }
      return Object.keys(base).length > 0 ? base : undefined;
    })();

    // Fail closed on accountKind: never accept invalid values such as "api_key".
    const accountKind = parseAccountKind(snap.accountKind) ?? "api";

    const nextCred: VirtualAccountCredential = {
      type: "api_key",
      provider: upstreamProvider,
      keyRef: { ...connection.keyRef },
      accountKind,
      servedModels: effectiveServedModels,
      servedKinds: [...snap.servedKinds],
      ...(effectiveWireModelIds ? { wireModelIds: effectiveWireModelIds } : {}),
      ...(display ? { display } : {}),
      via: {
        adapter: adapterId,
        connectionProfileId,
        prefix,
        ref,
        label: snap.label.trim() || adapterId,
      },
    };

    plannedTargetIds.add(targetProfileId);
    keptProfileIds.add(targetProfileId);
    syncedCount += 1;

    if (!existingMatch || !prevCred) {
      planned.push({
        kind: "add",
        targetProfileId,
        nextCred,
        servedModelsLength: snap.servedModels.length,
      });
      continue;
    }

    const prevProfileId = existingMatch.profileId;
    const mergedCred = carryForwardOperatorMetadata(prevCred, nextCred) as VirtualAccountCredential;
    // The router had this account off (or said the vendor suspended it) at the last sync: a change to active now
    // is the router saying the suspension is over (#997 review P3-1). Read before this write replaces the display.
    const wasOffUpstream = prevCred.display?.status === "disabled_upstream" || Boolean(prevCred.display?.suspension);

    if (prevProfileId !== targetProfileId) {
      planned.push({
        kind: "rename",
        prevProfileId,
        targetProfileId,
        mergedCred,
        nextCred,
        state: existingMatch.state,
        servedModelsLength: snap.servedModels.length,
        wasOffUpstream,
      });
    } else {
      stayingInPlaceIds.add(targetProfileId);
      planned.push({
        kind: "keep",
        targetProfileId,
        prevCred,
        mergedCred,
        nextCred,
        servedModelsLength: snap.servedModels.length,
        wasOffUpstream,
      });
    }
  }

  // Phase 2 (atomic apply, completely independent of snapshot enumeration order):
  // 2a. Remove owned profiles that vanished or are vacating their slot, and clear stale per-profile
  //     state for every vacated/added/renamed slot before writing the new ref-keyed state.
  for (const oldProfileId of initialOwnedProfileIds) {
    if (!stayingInPlaceIds.has(oldProfileId)) {
      delete store.profiles[oldProfileId];
      clearPerProfileStoreState(store, oldProfileId);
      if (!keptProfileIds.has(oldProfileId)) {
        result.removed.push(oldProfileId);
      }
    }
  }
  for (const item of planned) {
    if (item.kind !== "keep") {
      clearPerProfileStoreState(store, item.targetProfileId);
    }
  }

  let suspensionLifted = false;
  let tombstonesCleared = false;
  // 2b. Write every planned profile and restore ref-keyed state (or enroll fresh with holdBillingUses).
  for (const item of planned) {
    // A removal tombstone left by a direct sign-in once held at this id does not apply to the router's account:
    // drop it, so no reconcile can mistake the router account for the removed sign-in (T-1206).
    if (store.externalCliRemoved && Object.hasOwn(store.externalCliRemoved, item.targetProfileId)) {
      delete store.externalCliRemoved[item.targetProfileId];
      if (Object.keys(store.externalCliRemoved).length === 0) {
        delete store.externalCliRemoved;
      }
      tombstonesCleared = true;
    }
    if (item.kind === "add") {
      store.profiles[item.targetProfileId] = item.nextCred;
      writeNewAccountPlacements({
        store,
        profileId: item.targetProfileId,
        holdBillingUses: true,
        now: params.now,
      });
      result.added.push(item.targetProfileId);
      continue;
    }

    if (item.kind === "rename") {
      store.profiles[item.targetProfileId] = item.mergedCred;
      restorePerProfileStoreState(store, item.targetProfileId, item.state);
      result.renamedProfiles[item.prevProfileId] = item.targetProfileId;
      result.updated.push(item.targetProfileId);
      result.updatedFields[item.targetProfileId] = ["rename"];
    } else {
      const fields = changedVirtualCredentialFields(item.prevCred, item.mergedCred);
      if (fields.length > 0) {
        store.profiles[item.targetProfileId] = item.mergedCred;
        result.updated.push(item.targetProfileId);
        result.updatedFields[item.targetProfileId] = fields;
      }
    }

    // The router had the account off and now says it serves again: a vendor suspension Arc recorded is over (appeal
    // won, or the operator re-enabled it in the router). Lift it on that change only, never on every active sync, so a
    // router that never switches a suspended account off cannot clear Arc's suspension each sync.
    if (
      item.wasOffUpstream &&
      item.nextCred.display?.status === "active" &&
      liftVendorSuspensionDisable(store, item.targetProfileId)
    ) {
      suspensionLifted = true;
      log.info(`${adapterId}: vendor suspension lifted, the router reports ${item.targetProfileId} active`);
    }

    // Never prune operator kind switches on a 0-model snapshot (temporarily not serving).
    if (
      item.servedModelsLength > 0 &&
      item.nextCred.servedKinds.length > 0 &&
      pruneUnservedVirtualKindPlaces(store, item.targetProfileId, item.nextCred.servedKinds)
    ) {
      prunedPlaces = true;
    }
  }

  // 2c. Simultaneously rewrite renamed IDs in `store.order` and `store.lastGood` so swaps stay intact.
  if (Object.keys(result.renamedProfiles).length > 0) {
    if (store.order) {
      for (const [prov, list] of Object.entries(store.order)) {
        if (!Array.isArray(list)) {
          continue;
        }
        const seen = new Set<string>();
        const mapped: string[] = [];
        for (const id of list) {
          const next = result.renamedProfiles[id] ?? id;
          if (next && !seen.has(next)) {
            seen.add(next);
            mapped.push(next);
          }
        }
        store.order[prov] = mapped;
      }
    }
    if (store.lastGood) {
      for (const [prov, id] of Object.entries(store.lastGood)) {
        if (typeof id === "string" && Object.hasOwn(result.renamedProfiles, id)) {
          store.lastGood[prov] = result.renamedProfiles[id];
        }
      }
    }
  }

  // Unpinned router pool off by default once >= 1 individual synced account exists.
  if (syncedCount >= 1) {
    result.unpinnedDefaultOff = placeConnectionUnpinnedOffByDefault(store, connectionProfileId);
  }

  result.changed =
    result.added.length > 0 ||
    result.updated.length > 0 ||
    result.removed.length > 0 ||
    suspensionLifted ||
    tombstonesCleared ||
    prunedPlaces ||
    result.unpinnedDefaultOff;
  if (maxObservedSlotNumber > 0) {
    recordAdapterAccountHighWater(adapterId, maxObservedSlotNumber);
  }
  return result;
}

function isNewlySyncedProfileUsable(profileId: string, store: AuthProfileStore, now: number): boolean {
  const cred = store.profiles?.[profileId];
  if (!cred) {
    return false;
  }
  if (store.arcUse?.[profileId]?.allowed === false) {
    return false;
  }
  const opDisable = store.operatorDisabled?.[profileId];
  if (opDisable && (opDisable.until == null || opDisable.until > now)) {
    return false;
  }
  // Transient cooldowns (`usageStats.cooldownUntil` / `disabledUntil`, router `nextRetryAt`)
  // belong to runtime failover, never permanent Default Pool order (router-accounts/plan.md, D-1201).
  if (isVirtualAccountCredential(cred)) {
    const status = cred.display?.status;
    if (status === "sign_in_failed" || status === "disabled_upstream" || status === "not_serving") {
      return false;
    }
    if (!Array.isArray(cred.servedModels) || cred.servedModels.length === 0) {
      return false;
    }
  }
  return true;
}

/**
 * Stable-partition newly synced accounts so usable accounts always precede durably unusable ones
 * (signed out, disabled upstream, not serving, empty servedModels, or off) when appended to
 * Default Pool (D-1201, router-accounts plan, D-1207 account-pools-membership, T-1209). Transient
 * cooldowns are left to runtime failover, and existing entries in Default Pool are never reordered.
 */
export function orderNewlySyncedForDefaultPool(
  profileIds: readonly string[],
  store: AuthProfileStore,
  options?: { now?: number },
): string[] {
  const now = options?.now ?? Date.now();
  const usable: string[] = [];
  const unusable: string[] = [];
  for (const id of profileIds) {
    if (isNewlySyncedProfileUsable(id, store, now)) {
      usable.push(id);
    } else {
      unusable.push(id);
    }
  }
  return [...usable, ...unusable];
}

/** Rewrite renamed profile IDs in a `harnessPool:*` setting value, or undefined when unchanged. */
function harnessPoolWithRenamedProfiles(value: unknown, renamed: ReadonlyMap<string, string>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || renamed.size === 0) {
    return undefined;
  }
  const record = value as { accounts?: unknown; out?: unknown };
  const next: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  let changed = false;
  if (Array.isArray(record.out)) {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const id of record.out) {
      if (typeof id !== "string") {
        // Kept, so a damaged list still reads as damaged (`harnessPoolRecordOfValue`).
        out.push(id);
        continue;
      }
      const mapped = renamed.get(id) ?? id;
      if (mapped !== id) {
        changed = true;
      }
      if (!seen.has(mapped)) {
        seen.add(mapped);
        out.push(mapped);
      } else {
        changed = true;
      }
    }
    if (changed) {
      next.out = out;
    }
  }
  if (Array.isArray(record.accounts)) {
    const seen = new Set<string>();
    const accounts: unknown[] = [];
    let accountsChanged = false;
    for (const entry of record.accounts) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        accounts.push(entry);
        continue;
      }
      const rec = entry as Record<string, unknown>;
      const rawId = typeof rec.profileId === "string" ? rec.profileId : "";
      const mapped = rawId ? (renamed.get(rawId) ?? rawId) : rawId;
      if (mapped && seen.has(mapped)) {
        accountsChanged = true;
        continue;
      }
      if (mapped) {
        seen.add(mapped);
      }
      if (rawId && mapped !== rawId) {
        accountsChanged = true;
        accounts.push({ ...rec, profileId: mapped });
      } else {
        accounts.push(entry);
      }
    }
    if (accountsChanged) {
      changed = true;
      next.accounts = accounts;
    }
  }
  return changed ? next : undefined;
}

/** Drop vanished profile IDs from a `harnessPool:*` setting value, or undefined when unchanged. */
export function harnessPoolWithoutProfiles(value: unknown, removed: ReadonlySet<string>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || removed.size === 0) {
    return undefined;
  }
  const record = value as { accounts?: unknown; out?: unknown };
  const next: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  let changed = false;
  if (Array.isArray(record.out)) {
    const out = record.out.filter((id) => !(typeof id === "string" && removed.has(id)));
    changed ||= out.length !== record.out.length;
    next.out = out;
  }
  if (Array.isArray(record.accounts)) {
    const accounts = record.accounts.filter((entry) => {
      const profileId = (entry as { profileId?: unknown } | null)?.profileId;
      return !(typeof profileId === "string" && removed.has(profileId));
    });
    changed ||= accounts.length !== record.accounts.length;
    next.accounts = accounts;
  }
  return changed ? next : undefined;
}

/** Collect previously stored `via.ref -> prefix` mappings for one connection so 0-model syncs preserve prefixes. */
export function knownPrefixesByRefForConnection(
  store: AuthProfileStore,
  connectionProfileId: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const credential of Object.values(store.profiles ?? {})) {
    if (isVirtualAccountCredential(credential) && credential.via.connectionProfileId === connectionProfileId) {
      out[credential.via.ref] = credential.via.prefix;
      continue;
    }
    if (credential.type === "api_key" && credential.metadata?.routerDerivedFrom === connectionProfileId) {
      const ref = credential.metadata.routerRef?.trim();
      const prefix = credential.metadata.routerPrefix?.trim();
      if (ref && prefix) {
        out[ref] = prefix;
      }
    }
  }
  return out;
}

/** Resolve the registered `VirtualAccountAdapter` for a provider record or provider id. */
export function resolveVirtualAccountAdapterForProvider(
  providerId: string,
  record?: ProviderRecord,
): VirtualAccountAdapter | undefined {
  if (record?.type) {
    const byType = getVirtualAccountAdapter(record.type);
    if (byType) {
      return byType;
    }
  }
  return getVirtualAccountAdapter(providerId);
}

export type SyncAdapterAccountsParams = {
  provider: string;
  agentDir?: string;
  adapter?: VirtualAccountAdapter;
  /** Pre-built connection context (optional; derived from `providers.db` + Vault when omitted). */
  conn?: AdapterConnectionContext;
  /** Pre-fetched snapshots (optional; calls `adapter.listAccounts(conn)` when omitted). */
  snapshots?: readonly VirtualAccountSnapshot[];
  /** What the read behind `snapshots` listed. Without it those snapshots don't count toward an account being deleted. */
  listing?: AdapterAccountListing;
  /** Fallback stripped view from discovery when an adapter is not registered in a unit test. */
  fallbackView?: RouterManagementView;
  getProvider?: (id: string) => ProviderRecord | undefined;
  resolveManagementKey?: (
    provider: string,
  ) => Promise<{ ok: true; secret: string; routerRoot: string } | { ok: false }>;
  migrate?: typeof migrateVirtualAccountsIfNeeded;
  retireLeftovers?: typeof retireRouterLeftovers;
  /** Test seam for injecting partial saved-choice repair failures during first-sync replay. */
  repairDeps?: {
    writeMigratedModelRefs?: typeof writeMigratedModelRefs;
    retargetRoutingReferences?: typeof retargetRoutingReferences;
    rewritePoolStrategies?: typeof rewriteStrategyModelsInAccountPools;
    rewriteConfig?: typeof applySavedChoicesConfigRewrite;
    rewriteHarnessAgents?: typeof rewriteHarnessAgentsSavedChoices;
  };
  /** Clear held signed-out usage issues for unflagged accounts on an operator-triggered sync. */
  clearSignedOutHolds?: boolean;
  fetchFn?: typeof fetch;
  now?: () => number;
};

/**
 * Sync one `VirtualAccountAdapter` connection's accounts into `auth-profiles.json` and
 * `routing.db` (`Default Pool` append/removal + `harnessPool:*` cleanup).
 *
 * - Never drops existing accounts when `adapter.listAccounts(conn)` fails/throws.
 * - Retries pending offline-boot migration (`migrateVirtualAccountsIfNeeded`) using the
 *   live snapshots before reconciling.
 * - Zero full scans of per-agent `sessions.db` files.
 */
export async function syncAdapterAccounts(
  params: SyncAdapterAccountsParams,
): Promise<AppliedAdapterAccounts | undefined> {
  const nowFn = params.now ?? Date.now;
  const now = nowFn();
  const providerId = params.provider.trim();
  if (!providerId) {
    return undefined;
  }

  const record = (params.getProvider ?? getProvider)(providerId);
  const adapter = params.adapter ?? resolveVirtualAccountAdapterForProvider(providerId, record);
  // Strict no-op when the VirtualAccountAdapter itself is not registered/mounted:
  // never treat an absent adapter (even with `snapshots: []` or `fallbackView`)
  // as returning 0 accounts and wiping stored `:via:` profiles (D-1205 Step 9).
  if (!adapter) {
    return undefined;
  }
  const adapterId = adapter.id;

  const initialStore = params.agentDir
    ? loadAuthProfileStoreForAgent(params.agentDir, { allowKeychainPrompt: false })
    : ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });

  const connectionProfileId = params.conn?.connectionProfileId ?? adapterConnectionProfileId(initialStore, providerId);
  const knownPrefixesByRef = connectionProfileId
    ? knownPrefixesByRefForConnection(initialStore, connectionProfileId)
    : {};

  let snapshots: readonly VirtualAccountSnapshot[] | undefined = params.snapshots;
  let listing = params.snapshots ? params.listing : undefined;
  let snapshotSource: SnapshotEvidenceSource = "live";

  if (!snapshots) {
    if (adapter) {
      let conn = params.conn;
      if (!conn) {
        if (!record || !record.enabled || !connectionProfileId) {
          return undefined;
        }
        const routerRoot = normalizeRouterUpstreamRootUrl(record.baseUrl);
        const managementKeyItemId = readRouterPanelMeta(record.meta)?.managementKeyVaultItemId;
        if (!routerRoot || !managementKeyItemId) {
          return undefined;
        }
        const key = await (
          params.resolveManagementKey ??
          ((p: string) => resolveRouterManagementUsageKey(p, { purpose: "sync virtual accounts" }))
        )(providerId).catch(() => ({ ok: false as const }));
        if (!key.ok || !key.secret.trim()) {
          return undefined;
        }
        const resolvedRoot = normalizeRouterUpstreamRootUrl(key.routerRoot);
        if (!resolvedRoot || resolvedRoot !== routerRoot) {
          log.warn(`evt=adapter_sync_root_mismatch provider=${providerId} adapter=${adapterId}`);
          return undefined;
        }
        const guard = guardRouterManagementFetch({
          provider: providerId,
          managementKey: key.secret,
          fetchFn: params.fetchFn ?? fetch,
          now: nowFn,
        });
        if (guard.heldUntil() !== undefined) {
          // The router refused this key earlier: nothing is sent, and the card says why (T-1209).
          recordRouterSyncFailure({ provider: providerId, reason: "key_refused", managementKeyItemId, now });
          return undefined;
        }
        conn = {
          connectionProfileId,
          providerId,
          baseUrl: record.baseUrl ?? `${key.routerRoot}/v1`,
          managementRoot: key.routerRoot,
          managementToken: key.secret, // secret-scan-ok: runtime value from Vault
          managementFetch: guard.fetchFn,
          managementHeldUntil: guard.heldUntil,
          timeoutMs: DEFAULT_ADAPTER_SYNC_TIMEOUT_MS,
          now: nowFn,
          operatorScoped: true,
          knownPrefixesByRef,
        };
      }
      try {
        snapshots = await adapter.listAccounts({
          ...conn,
          knownPrefixesByRef: { ...knownPrefixesByRef, ...conn.knownPrefixesByRef },
          onListing: (read) => {
            listing = read;
          },
        });
      } catch (err) {
        const errCode = err instanceof Error ? err.name : "error";
        // The plugin's reason when it gave one (T-1209); a read that throws without one could not reach the router.
        const failure = routerSyncFailureOf(err) ?? "unreachable";
        recordRouterSyncFailure({
          provider: providerId,
          reason: failure,
          managementKeyItemId: readRouterPanelMeta(record?.meta)?.managementKeyVaultItemId,
          now,
        });
        log.warn(
          `evt=adapter_sync_list_failed provider=${providerId} adapter=${adapterId} err=${errCode} reason=${failure}`,
        );
        return undefined;
      }
      if (snapshots.some((snap) => snap.modelListUnreadable)) {
        recordRouterSyncFailure({
          provider: providerId,
          reason: "models_unreadable",
          managementKeyItemId: readRouterPanelMeta(record?.meta)?.managementKeyVaultItemId,
          now,
        });
      } else {
        clearRouterSyncFailure(providerId);
      }
    } else if (params.fallbackView) {
      snapshots = snapshotsFromRouterManagementView(params.fallbackView, {
        knownPrefixesByRef,
        operatorScoped: true,
      });
      snapshotSource = "cache";
    } else {
      return undefined;
    }
  }

  // Record latest listed snapshots for panel status & naming confirm prompts, keeping prior models when unreadable.
  const snapshotsForCache =
    connectionProfileId && snapshots.some((snap) => snap.modelListUnreadable)
      ? snapshots.map((snap) => {
          if (
            !snap.modelListUnreadable ||
            snap.display?.status === "disabled_upstream" ||
            snap.display?.status === "sign_in_failed"
          ) {
            return snap;
          }
          const prev = Object.values(initialStore.profiles ?? {}).find(
            (cred): cred is VirtualAccountCredential =>
              isVirtualAccountCredential(cred) &&
              cred.via.connectionProfileId === connectionProfileId &&
              cred.via.ref === snap.ref,
          );
          if (!prev) {
            return snap;
          }
          const status =
            prev.servedModels.length > 0 && snap.display?.status === "not_serving" ? "active" : snap.display?.status;
          return {
            ...snap,
            servedModels: [...prev.servedModels],
            ...(prev.wireModelIds && Object.keys(prev.wireModelIds).length > 0
              ? { wireModelIds: { ...prev.wireModelIds } }
              : {}),
            ...(snap.display ? { display: { ...snap.display, ...(status ? { status } : {}) } } : {}),
          };
        })
      : snapshots;
  setAdapterSnapshots(providerId, snapshotsForCache);

  // Feed adapter-reported model effort definitions (e.g. Antigravity) into the virtual-account synthesizer cache.
  for (const snap of snapshots) {
    if (snap.modelEfforts && Object.keys(snap.modelEfforts).length > 0) {
      setVirtualAccountModelEfforts(snap.provider, snap.modelEfforts);
    }
  }

  // First-sync migration hook: if boot was offline and legacy derived profiles remain, migrate them
  // atomically now using these snapshots before running normal reconciliation. Stop normal sync if
  // migration fails or leaves this parent connection still pending.
  if (connectionProfileId && hasLegacyRouterDerivedProfiles(initialStore)) {
    let migrationResult: VirtualAccountMigrationResult | undefined;
    try {
      migrationResult = await (params.migrate ?? migrateVirtualAccountsIfNeeded)({
        ...(params.agentDir ? { agentDir: params.agentDir } : {}),
        snapshotsByConnection: { [connectionProfileId]: snapshots },
        snapshotSourceByConnection: { [connectionProfileId]: snapshotSource },
        adapterIdByConnection: { [connectionProfileId]: adapterId },
        skipLiveRead: true,
        now: nowFn,
      });
    } catch (err) {
      const errCode = err instanceof Error ? err.name : "error";
      log.warn(`evt=adapter_sync_migration_retry_failed provider=${providerId} err=${errCode}`);
      return undefined;
    }
    if (
      migrationResult.status === "store_unavailable" ||
      migrationResult.pendingOfflineConnections.includes(connectionProfileId)
    ) {
      log.warn(
        `evt=adapter_sync_deferred_pending_migration provider=${providerId} connection=${connectionProfileId} status=${migrationResult.status}`,
      );
      return undefined;
    }
    if (migrationResult.migratedCount > 0) {
      // The move just ran on this sync: retire what it leaves behind (see router-leftovers.ts).
      await (params.retireLeftovers ?? retireRouterLeftovers)();
    }
  }

  let syncResult: AppliedAdapterAccounts | undefined;
  let postStoreSnapshot: AuthProfileStore | undefined;
  let liveProfileIdsBeforeSync: string[] = [];
  let liveProfileIdsAfterSync: string[] = [];
  let preOwnedRefs = new Map<
    string,
    { connectionProfileId: string; ref: string; provider: string; accountId?: string; email?: string }
  >();
  let signedOutRefsBefore = new Set<string>();
  let migrationStillPendingForConnection = false;
  let routerChangedInFlight = false;
  const initialRecordRoot = normalizeRouterUpstreamRootUrl(record?.baseUrl);

  const saved = await updateAuthProfileStoreWithLock({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (store) => {
      if (record) {
        const latestRecord = (params.getProvider ?? getProvider)(providerId);
        const latestRoot = normalizeRouterUpstreamRootUrl(latestRecord?.baseUrl);
        if (
          !latestRecord ||
          (record.enabled && !latestRecord.enabled) ||
          (initialRecordRoot && latestRoot !== initialRecordRoot)
        ) {
          routerChangedInFlight = true;
          return false;
        }
      }
      if (
        connectionProfileId &&
        listLegacyRouterDerivedProfiles(store).some((entry) => entry.connectionProfileId === connectionProfileId)
      ) {
        migrationStillPendingForConnection = true;
        return false;
      }
      liveProfileIdsBeforeSync = Object.keys(store.profiles ?? {});
      const refsBefore = new Map<
        string,
        { connectionProfileId: string; ref: string; provider: string; accountId?: string; email?: string }
      >();
      const failedBefore = new Set<string>();
      for (const [id, cred] of Object.entries(store.profiles ?? {})) {
        if (isVirtualAccountCredential(cred)) {
          refsBefore.set(id, {
            connectionProfileId: cred.via.connectionProfileId,
            ref: cred.via.ref,
            provider: normalizeProviderIdForAuth(cred.provider),
            ...(cred.display?.accountId ? { accountId: cred.display.accountId } : {}),
            ...(cred.display?.email ? { email: cred.display.email } : {}),
          });
          if (cred.via.connectionProfileId === connectionProfileId && cred.display?.status === "sign_in_failed") {
            failedBefore.add(cred.via.ref);
          }
        }
      }
      const routerRoot = normalizeRouterUpstreamRootUrl(params.conn?.baseUrl ?? record?.baseUrl);
      const savedCounter = readRouterPanelMeta(record?.meta)?.nextAccountNumber;
      const outcome = applyAdapterAccountsToStore(store, {
        adapterId,
        provider: providerId,
        ...(connectionProfileId ? { connectionProfileId } : {}),
        ...(routerRoot ? { routerRoot } : {}),
        ...(savedCounter !== undefined ? { minNextAccountNumber: savedCounter } : {}),
        routingStoreAvailable: openRoutingStoreHandle() !== null,
        snapshots,
        now,
      });
      syncResult = outcome;
      preOwnedRefs = refsBefore;
      signedOutRefsBefore = failedBefore;
      liveProfileIdsAfterSync = Object.keys(store.profiles ?? {});
      if (outcome.changed) {
        postStoreSnapshot = structuredClone(store);
      }
      return outcome.changed;
    },
  });

  if (routerChangedInFlight || migrationStillPendingForConnection || !saved || !syncResult) {
    return undefined;
  }

  let signInCleared = false;
  let signInStatusChanged = false;
  for (const [profileId, cred] of Object.entries((postStoreSnapshot ?? saved).profiles ?? {})) {
    if (!isVirtualAccountCredential(cred) || cred.via.connectionProfileId !== connectionProfileId) {
      continue;
    }
    const wasFailed = signedOutRefsBefore.has(cred.via.ref);
    const nowFailed = cred.display?.status === "sign_in_failed";
    if ((wasFailed || params.clearSignedOutHolds) && !nowFailed && cred.display?.status !== "disabled_upstream") {
      clearSignedOutUsageHold({ profileId }, wasFailed);
      signInCleared ||= wasFailed;
    } else if (wasFailed !== nowFailed) {
      signInStatusChanged = true;
    }
  }
  if (signInCleared) {
    emitCatalogChanged("router.signInCleared");
  } else if (signInStatusChanged) {
    emitCatalogChanged("router.statusChanged");
  }

  // Clear stale removal rows for any account that was already live before this sync or is
  // live after it succeeded (even when the sync changed nothing in the auth store, or when
  // the first sync after upgrade dropped a previously-live account).
  const liveSeenIds = new Set([...liveProfileIdsBeforeSync, ...liveProfileIdsAfterSync]);
  if (liveSeenIds.size > 0) {
    const removedNow = readRemovedAccounts();
    if (removedNow.size > 0) {
      const staleLiveIds = [...liveSeenIds].filter((id) => removedNow.has(id));
      if (staleLiveIds.length > 0) {
        forgetRemovedAccounts(staleLiveIds);
      }
    }
  }

  if (snapshotSource === "live" && connectionProfileId) {
    const routerRoot = normalizeRouterUpstreamRootUrl(params.conn?.baseUrl ?? record?.baseUrl);
    const newlyMissing = syncResult.removed
      .filter((id) => !Object.hasOwn(syncResult!.renamedProfiles, id))
      .map((profileId) => ({
        profileId,
        identityHash: routerAccountIdentityHash(routerRoot, preOwnedRefs.get(profileId)?.ref),
      }));
    const listedIdentities =
      routerRoot && listing?.complete
        ? new Set(listing.refs.flatMap((ref) => routerAccountIdentityHash(routerRoot, ref) ?? []))
        : undefined;
    reconcilePendingRouterDrops({
      connectionProfileId,
      liveProfileIds: new Set(liveProfileIdsAfterSync),
      ...(listedIdentities ? { listedIdentities } : {}),
      newlyMissing,
      now,
    });
  }

  for (const line of refusalLinesToLog(connectionProfileId ?? providerId, syncResult.refused)) {
    log.warn(`${providerId}: ${line}`);
  }
  for (const line of changeLinesToLog(syncResult)) {
    log.info(`${providerId}: ${line}`);
  }

  // Apply prefix/provider renames in routing.db (`account_pools`, `migrated_profiles`, `harnessPool:*`)
  // so an existing account keeps its exact pool slot and active sessions lazily redirect (without
  // writing cyclic or still-live redirect rows such as an `a1 <-> a2` swap).
  if (Object.keys(syncResult.renamedProfiles).length > 0) {
    const acyclicRedirects = filterAcyclicRedirectsForStore(
      syncResult.renamedProfiles,
      (postStoreSnapshot ?? initialStore).profiles,
    );
    try {
      rewriteProfilesInAccountPools(syncResult.renamedProfiles, { now });
      if (Object.keys(acyclicRedirects).length > 0) {
        writeMigratedProfiles(acyclicRedirects, now);
      }
    } catch (err) {
      log.warn(`evt=adapter_sync_pool_rename_failed provider=${providerId} err=${String(err)}`);
    }
    const renamedMap = new Map(Object.entries(syncResult.renamedProfiles));
    const renameRewrite: RoutingReferenceRewrite = {
      chain: () => undefined,
      providerOrder: () => undefined,
      harnessPool: (value) => harnessPoolWithRenamedProfiles(value, renamedMap),
      rowKey: () => undefined,
      kindSeed: () => undefined,
    };
    await retargetRoutingReferences(renameRewrite, { apply: true }).catch((err) => {
      log.warn(`evt=adapter_sync_harness_pool_rename_failed provider=${providerId} err=${String(err)}`);
    });
  }

  // Snapshot pool positions & harnessPool entries for vanished copies BEFORE handling added copies so a same-sync
  // delete + re-sign-in (which changes `via.ref`) immediately restores its old pools via stable identity (T-1215).
  if (syncResult.removed.length > 0) {
    log.info(`${providerId}: virtual accounts removed: ${syncResult.removed.join(", ")}`);
    const removedRefs: VanishedRouterCopyRef[] = [];
    for (const removedId of syncResult.removed) {
      if (Object.hasOwn(syncResult.renamedProfiles, removedId)) {
        continue;
      }
      const refInfo = preOwnedRefs.get(removedId);
      if (refInfo) {
        removedRefs.push({
          profileId: removedId,
          connectionProfileId: refInfo.connectionProfileId,
          ref: refInfo.ref,
          provider: refInfo.provider,
          ...(refInfo.accountId ? { accountId: refInfo.accountId } : {}),
          ...(refInfo.email ? { email: refInfo.email } : {}),
        });
      }
    }
    if (removedRefs.length > 0) {
      try {
        rememberVanishedRouterCopyPools(removedRefs, now);
      } catch (err) {
        log.warn(`evt=adapter_sync_pool_remember_failed provider=${providerId} err=${String(err)}`);
      }
    }
    try {
      removeProfilesFromAccountPools(syncResult.removed, now);
    } catch (err) {
      log.warn(`evt=adapter_sync_pool_remove_failed provider=${providerId} err=${String(err)}`);
    }
    const removedSet = new Set(syncResult.removed);
    const rewrite: RoutingReferenceRewrite = {
      chain: () => undefined,
      providerOrder: () => undefined,
      harnessPool: (value) => harnessPoolWithoutProfiles(value, removedSet),
      rowKey: () => undefined,
      kindSeed: () => undefined,
    };
    await retargetRoutingReferences(rewrite, { apply: true }).catch((err) => {
      log.warn(`evt=adapter_sync_harness_pool_cleanup_failed provider=${providerId} err=${String(err)}`);
    });
    // Rules naming a vanished account are NOT edited, here or at start: a router may stop listing an account for a
    // moment. Compile skips the entry as `account_removed`, and it serves again once the router lists the account.
  }

  // Restore saved pools/harnessPools for returning copies (via.ref -> accountId -> email, fail-closed on ambiguity),
  // then place remaining new virtual accounts: live Add target -> single-pool Default -> multi-pool unrouted (T-1215).
  if (syncResult.added.length > 0) {
    log.info(`${providerId}: virtual accounts added: ${syncResult.added.join(", ")}`);
    const storeForSeed = postStoreSnapshot ?? initialStore;
    const addedSet = new Set(syncResult.added);
    const addedRefs: VanishedRouterCopyRef[] = [];
    for (const addedId of syncResult.added) {
      const cred = storeForSeed.profiles?.[addedId];
      if (cred && isVirtualAccountCredential(cred)) {
        addedRefs.push({
          profileId: addedId,
          connectionProfileId: cred.via.connectionProfileId,
          ref: cred.via.ref,
          provider: normalizeProviderIdForAuth(cred.provider),
          ...(cred.display?.accountId ? { accountId: cred.display.accountId } : {}),
          ...(cred.display?.email ? { email: cred.display.email } : {}),
        });
      }
    }
    const liveEmailCounts = new Map<string, number>();
    for (const [id, cred] of Object.entries(storeForSeed.profiles ?? {})) {
      if (addedSet.has(id) || !isVirtualAccountCredential(cred)) {
        continue;
      }
      const email = cred.display?.email?.trim();
      if (!email) {
        continue;
      }
      const scope = vanishedRouterCopyEmailScopeKey(
        cred.via.connectionProfileId,
        normalizeProviderIdForAuth(cred.provider),
        email,
      );
      liveEmailCounts.set(scope, (liveEmailCounts.get(scope) ?? 0) + 1);
    }
    let restoredIds = new Set<string>();
    if (addedRefs.length > 0) {
      try {
        restoredIds = restoreVanishedRouterCopyPools(addedRefs, now, { liveEmailCounts });
      } catch (err) {
        log.warn(`evt=adapter_sync_pool_restore_failed provider=${providerId} err=${String(err)}`);
      }
    }
    const orderedNew = orderNewlySyncedForDefaultPool(
      syncResult.added.filter((id) => !restoredIds.has(id)),
      storeForSeed,
      { now },
    );
    if (orderedNew.length > 0) {
      const existingIds = Object.keys(storeForSeed.profiles ?? {}).filter((id) => !addedSet.has(id));
      const candidates: PoolMemberCandidate[] = orderedNew.map((id) => {
        const cred = storeForSeed.profiles?.[id];
        if (cred && isVirtualAccountCredential(cred)) {
          const connProvider =
            storeForSeed.profiles?.[cred.via.connectionProfileId]?.provider ??
            cred.via.connectionProfileId.split(":")[0] ??
            cred.via.adapter;
          return {
            id,
            provider: normalizeProviderIdForAuth(cred.provider),
            routerCopy: true,
            routerAdapter: cred.via.adapter,
            routerConnectionProvider: connProvider,
          };
        }
        return {
          id,
          ...(cred?.provider ? { provider: normalizeProviderIdForAuth(cred.provider) } : {}),
          routerCopy: true,
        };
      });
      try {
        const placement = placeNewlySyncedRouterCopies({
          candidates,
          seedParams: {
            providerOrder: readRoutingTable().providerOrder ?? [],
            accountOrderByProvider: storeForSeed.order,
            allProfileIds: existingIds,
            resolveProvider: (id) => storeForSeed.profiles?.[id]?.provider,
            now,
          },
          now,
        });
        if (placement.unrouted.length > 0) {
          log.info(
            `evt=adapter_sync_router_copy_unrouted provider=${providerId} count=${placement.unrouted.length} ids=${placement.unrouted.join(",")}`,
          );
        }
      } catch (err) {
        log.warn(`evt=adapter_sync_pool_append_failed provider=${providerId} err=${String(err)}`);
      }
    }
  }

  // Keep `migrated_model_refs` current when virtual accounts are added or unpinned default-off
  // activates, and durably replay saved-choice repair across subsequent syncs and boots until
  // every store write succeeds (clearing `ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY` only at the end).
  const storeForRefs = postStoreSnapshot ?? saved;
  const repairPending = Boolean(connectionProfileId && hasPendingSavedChoicesRepair(storeForRefs, connectionProfileId));
  const shouldRepairSavedChoices = syncResult.unpinnedDefaultOff || repairPending;
  // The operator has the plain connection on again, and it serves: nothing more moves, and its chats get no redirect.
  const staysOnConnection = Boolean(connectionProfileId && plainConnectionServes(storeForRefs, connectionProfileId));
  if (staysOnConnection && repairPending) {
    await finishRoutersTurnedBackOn(storeForRefs, params.agentDir);
  }
  if (!staysOnConnection && (shouldRepairSavedChoices || syncResult.added.length > 0)) {
    const writeModelRefsFn = params.repairDeps?.writeMigratedModelRefs ?? writeMigratedModelRefs;
    const retargetFn = params.repairDeps?.retargetRoutingReferences ?? retargetRoutingReferences;
    const rewritePoolStrategiesFn = params.repairDeps?.rewritePoolStrategies ?? rewriteStrategyModelsInAccountPools;
    const rewriteConfigFn = params.repairDeps?.rewriteConfig ?? applySavedChoicesConfigRewrite;
    const rewriteHarnessAgentsFn = params.repairDeps?.rewriteHarnessAgents ?? rewriteHarnessAgentsSavedChoices;
    try {
      if (syncResult.unpinnedDefaultOff && connectionProfileId) {
        dropRouterSwitchOffNotice(connectionProfileId);
      }
      const existingModelRefs = readMigratedModelRefs();
      const existingProfileRefs = profileRefsOfRouters(
        readMigratedProfiles(),
        storeForRefs,
        connectionProfileId ? [connectionProfileId] : [],
      );
      const routerProvider = normalizeProviderIdForAuth(
        storeForRefs.profiles[connectionProfileId ?? ""]?.provider ?? providerId,
      );
      const plan = buildMigratedModelRefPlan({
        store: storeForRefs,
        ...pooledAccounts(),
        ...(connectionProfileId ? { connectionProfileIds: [connectionProfileId] } : {}),
        existingModelRefs: modelRefsOfProviders(existingModelRefs, (provider) => provider === routerProvider),
        now,
      });
      const savedChoicesRewrite = buildSavedChoicesRoutingRewrite({
        profileMap: existingProfileRefs,
        plan,
        rewriteHarnessPool: () => undefined,
      });
      // With no account of this router to move to (none in a pool yet), nothing is rewritten and the mark stays.
      const rewriting = shouldRepairSavedChoices && connectionProfileId && planHasAccountsOf(plan, connectionProfileId);
      if (rewriting) {
        // Before anything moves, the chats' redirects below included: when it throws, the next sync tries again.
        await saveRouterSwitchOffChanges({
          connectionProfileIds: [connectionProfileId],
          store: storeForRefs,
          plan,
          profileMap: existingProfileRefs,
          routing: savedChoicesRewrite,
          stillPending: (id) => isSavedChoicesRepairPendingNow(id, params.agentDir),
          now,
        });
      }
      const newSingleRefs: Record<string, string> = {};
      for (const [oldRef, newRef] of Object.entries(plan.singleRefs)) {
        if (existingModelRefs.get(oldRef) !== newRef) {
          newSingleRefs[oldRef] = newRef;
        }
      }
      let refsOk = true;
      if (Object.keys(newSingleRefs).length > 0) {
        try {
          writeModelRefsFn(newSingleRefs, now);
        } catch (err) {
          refsOk = false;
          log.warn(`evt=adapter_sync_migrated_model_refs_write_failed provider=${providerId} err=${String(err)}`);
        }
      }
      if (rewriting) {
        let routingOk = true;
        try {
          const scan = await retargetFn(savedChoicesRewrite, { apply: true });
          routingOk = scan !== null && !scan.rolledBack;
        } catch (err) {
          routingOk = false;
          log.warn(`evt=adapter_sync_saved_choices_routing_failed provider=${providerId} err=${String(err)}`);
        }
        let poolStrategiesOk = true;
        try {
          rewritePoolStrategiesFn((models) => rewriteMigratedModelChain(models, plan, existingProfileRefs), now);
        } catch (err) {
          poolStrategiesOk = false;
          log.warn(`evt=adapter_sync_saved_choices_pool_strategy_failed provider=${providerId} err=${String(err)}`);
        }
        const configOk = await rewriteConfigFn(plan, existingProfileRefs);
        const harnessOk = await rewriteHarnessAgentsFn(plan, existingProfileRefs);
        if (refsOk && routingOk && poolStrategiesOk && configOk && harnessOk && repairPending) {
          const cleared = await clearPendingSavedChoicesRepair({
            ...(params.agentDir ? { agentDir: params.agentDir } : {}),
            connectionProfileIds: [connectionProfileId],
          });
          if (!cleared) {
            log.warn(
              `evt=adapter_sync_saved_choices_pending_clear_failed provider=${providerId} connection=${connectionProfileId}`,
            );
          }
        }
      }
    } catch (err) {
      log.warn(`evt=adapter_sync_migrated_model_refs_failed provider=${providerId} err=${String(err)}`);
    }
  }

  setAdapterSyncRefusals(providerId, syncResult.refused);

  return syncResult;
}

/**
 * Notify a registered `VirtualAccountAdapter` when its parent connection is disconnected
 * (`auth-remove.ts` and `providers.delete`). Never throws.
 */
export async function notifyAdapterOnDisconnect(params: {
  provider: string;
  connectionProfileId: string;
  providerRecord?: ProviderRecord;
  adapter?: VirtualAccountAdapter;
  now?: () => number;
}): Promise<void> {
  setAdapterSyncRefusals(params.provider, undefined);
  const record = params.providerRecord ?? getProvider(params.provider);
  const adapter = params.adapter ?? resolveVirtualAccountAdapterForProvider(params.provider, record);
  if (!adapter?.onDisconnect) {
    return;
  }
  const baseUrl = record?.baseUrl?.trim() ?? "";
  const managementRoot = normalizeRouterUpstreamRootUrl(baseUrl);
  const conn: AdapterConnectionContext = {
    connectionProfileId: params.connectionProfileId,
    providerId: params.provider,
    baseUrl,
    ...(managementRoot ? { managementRoot } : {}),
    ...(params.now ? { now: params.now } : {}),
  };
  try {
    await adapter.onDisconnect(conn);
  } catch (err) {
    log.warn(
      `evt=adapter_on_disconnect_failed provider=${params.provider} connection=${params.connectionProfileId} err=${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
