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
import { normalizeRouterUpstreamRootUrl, readRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { guardRouterManagementFetch } from "../../gateway/router-panel/management-hold.js";
import { resolveRouterManagementUsageKey } from "../../gateway/router-panel/usage-key.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { carriesRouterDerivedMarker, isRouterDerivedProfile } from "../providers/router-management-view.js";
import type { RouterManagementView } from "../providers/router-provider.types.js";
import { isRouterAccountPrefix } from "../providers/router-upstreams.js";
import { getProvider, type ProviderRecord } from "../providers/store.js";
import {
  getVirtualAccountAdapter,
  virtualAccountProfileId,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountDisplay,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import { setVirtualAccountModelEfforts } from "../providers/virtual-account-models.js";
import { writeMigratedProfiles } from "../routing/migration-redirects.js";
import {
  appendProfilesToDefaultPool,
  removeProfilesFromAccountPools,
  rewriteProfilesInAccountPools,
} from "../routing/pools-store.js";
import { readRoutingTable, retargetRoutingReferences, type RoutingReferenceRewrite } from "../routing/store.js";
import {
  hasLegacyRouterDerivedProfiles,
  listLegacyRouterDerivedProfiles,
  migrateVirtualAccountsIfNeeded,
  placeConnectionUnpinnedOffByDefault,
  snapshotsFromRouterManagementView,
  type SnapshotEvidenceSource,
  type VirtualAccountMigrationResult,
} from "./migrate-virtual-accounts.js";
import { writeNewAccountPlacements } from "./routability.js";
import { ensureAuthProfileStore, loadAuthProfileStoreForAgent, updateAuthProfileStoreWithLock } from "./store.js";
import type { ApiKeyCredential, AuthProfileCredential, AuthProfileStore, VirtualAccountCredential } from "./types.js";
import { isVirtualAccountCredential, parseAccountKind } from "./virtual-account-fields.js";

const log = createSubsystemLogger("adapter-sync");

const DEFAULT_ADAPTER_SYNC_TIMEOUT_MS = 15_000;
const RESERVED_PREFIXES = new Set(["default"]);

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
  return isRouterDerivedProfile(profiles, profileId);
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
      isRouterDerivedProfile(profiles as Record<string, unknown>, profileId)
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
      !carriesRouterDerivedMarker(credential) &&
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
  reason: "hand-made-profile" | "no-connection-key" | "invalid-snapshot";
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

function sameKeyRef(a: ApiKeyCredential["keyRef"], b: ApiKeyCredential["keyRef"]): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function sameVirtualCredential(a: ApiKeyCredential, b: VirtualAccountCredential): boolean {
  if (
    a.provider !== b.provider ||
    !sameKeyRef(a.keyRef, b.keyRef) ||
    a.accountKind !== b.accountKind ||
    JSON.stringify(a.servedModels ?? []) !== JSON.stringify(b.servedModels) ||
    JSON.stringify(a.servedKinds ?? []) !== JSON.stringify(b.servedKinds) ||
    JSON.stringify(a.wireModelIds ?? null) !== JSON.stringify(b.wireModelIds ?? null) ||
    JSON.stringify(a.display ?? null) !== JSON.stringify(b.display ?? null) ||
    JSON.stringify(a.via ?? null) !== JSON.stringify(b.via)
  ) {
    return false;
  }
  const stripOp = (meta: Record<string, string> | undefined) => {
    const out: Record<string, string> = { ...meta };
    for (const key of OPERATOR_AUTHORED_METADATA_KEYS) {
      delete out[key];
    }
    return out;
  };
  return JSON.stringify(stripOp(a.metadata)) === JSON.stringify(stripOp(b.metadata));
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
  if (store.agentUse) {
    delete store.agentUse[profileId];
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
}

function movePerProfileStoreState(store: AuthProfileStore, fromId: string, toId: string): void {
  if (fromId === toId) {
    return;
  }
  clearPerProfileStoreState(store, toId);
  if (store.accountPlace?.[fromId] !== undefined) {
    store.accountPlace = { ...store.accountPlace, [toId]: store.accountPlace[fromId] };
    delete store.accountPlace[fromId];
  }
  if (store.accountKindPlaces?.[fromId] !== undefined) {
    store.accountKindPlaces = { ...store.accountKindPlaces, [toId]: structuredClone(store.accountKindPlaces[fromId]) };
    delete store.accountKindPlaces[fromId];
  }
  if (store.accountYes?.[fromId] !== undefined) {
    store.accountYes = { ...store.accountYes, [toId]: structuredClone(store.accountYes[fromId]) };
    delete store.accountYes[fromId];
  }
  if (store.agentUse?.[fromId] !== undefined) {
    store.agentUse = { ...store.agentUse, [toId]: structuredClone(store.agentUse[fromId]) };
    delete store.agentUse[fromId];
  }
  if (store.operatorDisabled?.[fromId] !== undefined) {
    store.operatorDisabled = { ...store.operatorDisabled, [toId]: structuredClone(store.operatorDisabled[fromId]) };
    delete store.operatorDisabled[fromId];
  }
  if (store.ownerBilling?.[fromId] !== undefined) {
    store.ownerBilling = { ...store.ownerBilling, [toId]: structuredClone(store.ownerBilling[fromId]) };
    delete store.ownerBilling[fromId];
  }
  if (store.usageStats?.[fromId] !== undefined) {
    store.usageStats = { ...store.usageStats, [toId]: structuredClone(store.usageStats[fromId]) };
    delete store.usageStats[fromId];
  }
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
      result.removed.push(profileId);
    }
  }
}

/**
 * Pure store reconciler for one `VirtualAccountAdapter` connection.
 * Runs inside `updateAuthProfileStoreWithLock`.
 */
export function applyAdapterAccountsToStore(
  store: AuthProfileStore,
  params: {
    adapterId: string;
    provider: string;
    connectionProfileId?: string;
    snapshots: readonly VirtualAccountSnapshot[];
    now?: number;
  },
): AdapterAccountsSyncResult & { changed: boolean; renamedProfiles: Record<string, string> } {
  const adapterId = params.adapterId.trim().toLowerCase();
  const result: AdapterAccountsSyncResult & { changed: boolean; renamedProfiles: Record<string, string> } = {
    adapterId,
    added: [],
    updated: [],
    removed: [],
    refused: [],
    unpinnedDefaultOff: false,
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

  // Index existing virtual accounts belonging to this connection by `via.ref` so 0-model
  // syncs preserve custom names, pool positions, billing, Used-for switches, and Turn off.
  const existingByRef = new Map<string, { profileId: string; credential: VirtualAccountCredential }>();
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (
      isVirtualAccountCredential(credential) &&
      credential.via.adapter.trim().toLowerCase() === adapterId &&
      credential.via.connectionProfileId === connectionProfileId
    ) {
      existingByRef.set(credential.via.ref, { profileId, credential });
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

  const keptProfileIds = new Set<string>();
  let prunedPlaces = false;
  let syncedCount = 0;

  for (const snap of params.snapshots) {
    const ref = snap.ref.trim();
    const upstreamProvider = normalizeProviderIdForAuth(snap.provider);
    if (!ref || !upstreamProvider) {
      continue;
    }

    const existingMatch = existingByRef.get(ref);
    const livePrefix = snap.prefix?.trim();
    const carriedPrefix =
      !livePrefix && snap.servedModels.length === 0 ? existingMatch?.credential.via.prefix : undefined;
    const prefix =
      livePrefix && livePrefixCounts.get(livePrefix) === 1
        ? livePrefix
        : carriedPrefix && !livePrefixCounts.has(carriedPrefix)
          ? carriedPrefix
          : undefined;

    if (!prefix || !isRouterAccountPrefix(prefix) || RESERVED_PREFIXES.has(prefix)) {
      if (livePrefix) {
        result.refused.push({
          profileId: virtualAccountProfileId(upstreamProvider, adapterId, livePrefix),
          reason: "invalid-snapshot",
        });
      }
      continue;
    }

    const targetProfileId = virtualAccountProfileId(upstreamProvider, adapterId, prefix);
    const existingAtTarget = store.profiles[targetProfileId];
    const existingAtTargetOwned = Boolean(
      existingAtTarget &&
      isVirtualAccountCredential(existingAtTarget) &&
      existingAtTarget.via.adapter.trim().toLowerCase() === adapterId &&
      existingAtTarget.via.connectionProfileId === connectionProfileId,
    );
    if (existingAtTarget && !existingAtTargetOwned) {
      result.refused.push({ profileId: targetProfileId, reason: "hand-made-profile" });
      continue;
    }

    const display: VirtualAccountDisplay | undefined = (() => {
      const base = snap.display ? { ...snap.display } : {};
      if (snap.servedModels.length === 0 && (!base.status || base.status === "active")) {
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
      servedModels: [...snap.servedModels],
      servedKinds: [...snap.servedKinds],
      ...(snap.wireModelIds && Object.keys(snap.wireModelIds).length > 0
        ? { wireModelIds: { ...snap.wireModelIds } }
        : {}),
      ...(display ? { display } : {}),
      via: {
        adapter: adapterId,
        connectionProfileId,
        prefix,
        ref,
        label: snap.label.trim() || adapterId,
      },
    };

    keptProfileIds.add(targetProfileId);
    syncedCount += 1;

    // Gate identity strictly by `via.ref`: a new account or a DIFFERENT `auth_index` replacing an
    // existing account at the same provider/prefix (whether in the same sync or after a prior
    // removal) MUST clear any stale account-specific state before enrolling with holdBillingUses.
    if (!existingMatch) {
      clearPerProfileStoreState(store, targetProfileId);
      store.profiles[targetProfileId] = nextCred;
      writeNewAccountPlacements({
        store,
        profileId: targetProfileId,
        holdBillingUses: true,
        now: params.now,
      });
      result.added.push(targetProfileId);
      continue;
    }

    const prevProfileId = existingMatch.profileId;
    const prevCred = existingMatch.credential;
    const mergedCred = carryForwardOperatorMetadata(prevCred, nextCred) as VirtualAccountCredential;

    if (prevProfileId !== targetProfileId) {
      clearPerProfileStoreState(store, targetProfileId);
      store.profiles[targetProfileId] = mergedCred;
      delete store.profiles[prevProfileId];
      movePerProfileStoreState(store, prevProfileId, targetProfileId);
      result.renamedProfiles[prevProfileId] = targetProfileId;
      result.updated.push(targetProfileId);
    } else if (!sameVirtualCredential(prevCred, mergedCred)) {
      store.profiles[targetProfileId] = mergedCred;
      result.updated.push(targetProfileId);
    }

    // Never prune operator kind switches on a 0-model snapshot (temporarily not serving).
    if (
      snap.servedModels.length > 0 &&
      nextCred.servedKinds.length > 0 &&
      pruneUnservedVirtualKindPlaces(store, targetProfileId, nextCred.servedKinds)
    ) {
      prunedPlaces = true;
    }
  }

  // Remove virtual accounts belonging to this connection that were not kept.
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    if (
      isVirtualAccountCredential(credential) &&
      credential.via.adapter.trim().toLowerCase() === adapterId &&
      credential.via.connectionProfileId === connectionProfileId &&
      !keptProfileIds.has(profileId)
    ) {
      delete store.profiles[profileId];
      result.removed.push(profileId);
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
    prunedPlaces ||
    result.unpinnedDefaultOff;
  return result;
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
    const out: string[] = [];
    for (const id of record.out) {
      if (typeof id !== "string") {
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
  /** Fallback stripped view from discovery when an adapter is not registered in a unit test. */
  fallbackView?: RouterManagementView;
  getProvider?: (id: string) => ProviderRecord | undefined;
  resolveManagementKey?: (
    provider: string,
  ) => Promise<{ ok: true; secret: string; routerRoot: string } | { ok: false }>;
  migrate?: typeof migrateVirtualAccountsIfNeeded;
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
): Promise<AdapterAccountsSyncResult | undefined> {
  const nowFn = params.now ?? Date.now;
  const now = nowFn();
  const providerId = params.provider.trim();
  if (!providerId) {
    return undefined;
  }

  const record = (params.getProvider ?? getProvider)(providerId);
  const adapter = params.adapter ?? resolveVirtualAccountAdapterForProvider(providerId, record);
  const adapterId = adapter?.id ?? record?.type ?? providerId;

  const initialStore = params.agentDir
    ? loadAuthProfileStoreForAgent(params.agentDir, { allowKeychainPrompt: false })
    : ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });

  const connectionProfileId = params.conn?.connectionProfileId ?? adapterConnectionProfileId(initialStore, providerId);
  const knownPrefixesByRef = connectionProfileId
    ? knownPrefixesByRefForConnection(initialStore, connectionProfileId)
    : {};

  let snapshots: readonly VirtualAccountSnapshot[] | undefined = params.snapshots;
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
        });
      } catch (err) {
        const errCode = err instanceof Error ? err.name : "error";
        log.warn(`evt=adapter_sync_list_failed provider=${providerId} adapter=${adapterId} err=${errCode}`);
        return undefined;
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
  }

  let syncResult:
    | (AdapterAccountsSyncResult & { changed: boolean; renamedProfiles: Record<string, string> })
    | undefined;
  let postStoreSnapshot: AuthProfileStore | undefined;
  let migrationStillPendingForConnection = false;

  const saved = await updateAuthProfileStoreWithLock({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (store) => {
      if (
        connectionProfileId &&
        listLegacyRouterDerivedProfiles(store).some((entry) => entry.connectionProfileId === connectionProfileId)
      ) {
        migrationStillPendingForConnection = true;
        return false;
      }
      const outcome = applyAdapterAccountsToStore(store, {
        adapterId,
        provider: providerId,
        ...(connectionProfileId ? { connectionProfileId } : {}),
        snapshots,
        now,
      });
      syncResult = outcome;
      if (outcome.changed) {
        postStoreSnapshot = structuredClone(store);
      }
      return outcome.changed;
    },
  });

  if (migrationStillPendingForConnection || !saved || !syncResult) {
    return undefined;
  }

  for (const refusal of syncResult.refused) {
    log.warn(`${providerId}: virtual account refused ${refusal.profileId} (${refusal.reason})`);
  }

  // Apply prefix/provider renames in routing.db (`account_pools`, `migrated_profiles`, `harnessPool:*`)
  // so an existing account keeps its exact pool slot and active sessions lazily redirect.
  if (Object.keys(syncResult.renamedProfiles).length > 0) {
    try {
      rewriteProfilesInAccountPools(syncResult.renamedProfiles, { now });
      writeMigratedProfiles(syncResult.renamedProfiles, now);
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

  // Append newly added virtual accounts to Default Pool (never reordering existing entries).
  if (syncResult.added.length > 0) {
    log.info(`${providerId}: virtual accounts added: ${syncResult.added.join(", ")}`);
    const storeForSeed = postStoreSnapshot ?? initialStore;
    try {
      appendProfilesToDefaultPool(syncResult.added, {
        providerOrder: readRoutingTable().providerOrder ?? [],
        accountOrderByProvider: storeForSeed.order,
        allProfileIds: Object.keys(storeForSeed.profiles ?? {}),
        resolveProvider: (id) => storeForSeed.profiles?.[id]?.provider,
        now,
      });
    } catch (err) {
      log.warn(`evt=adapter_sync_pool_append_failed provider=${providerId} err=${String(err)}`);
    }
  }

  // Remove vanished accounts from account_pools and harnessPool:* in routing.db (zero session scans).
  if (syncResult.removed.length > 0) {
    log.info(`${providerId}: virtual accounts removed: ${syncResult.removed.join(", ")}`);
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
  }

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
