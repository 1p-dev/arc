/**
 * Atomic, idempotent, offline-safe customer-install migration from legacy
 * router-derived profiles (`provider: "cliproxy"` with `metadata.routerDerivedFrom`
 * + `metadata.routerPrefix`) to real upstream virtual accounts
 * (`<upstreamProvider>:via:<adapter>:<prefix>` carrying canon `accountKind`,
 * `servedModels`, `servedKinds`, `wireModelIds`, `display`, and `via`).
 *
 * Design & hard billing invariants (D-1203, 01-adapter-and-accounts.md §6):
 * - Zero full scans of per-agent `sessions.db` files. Active sessions lazily
 *   redirect on single-session point reads via `migrated_profiles` and
 *   `migrated_model_refs` in `routing.db`.
 * - Offline-boot safe: if a router is unreachable and has no cached management
 *   metadata, its legacy profiles remain untouched and migration retries cleanly
 *   on the first successful sync.
 * - Fail-closed billing:
 *   1. Any profile that was held (`not_routable`), `pay_per_use`, or lacked
 *      operator billing consent stays held / `pay_per_use` after migration.
 *   2. Any profile whose upstream provider or canon `accountKind` cannot be
 *      verified fails closed as `accountKind: "api"` and `not_routable`.
 *   3. Vault management keys (`router-management-key:<id>`) and endpoint-bound
 *      client keys stay untouched on the parent connection (`cliproxy:default`).
 */

import type { AccountKind } from "../../canon/account-kind.js";
import { carryForwardOperatorMetadata } from "../../canon/account-name.js";
import type { AccountPlace, RoutableKind } from "../../canon/account-routability.js";
import { ACCOUNT_USE_STORE_KEY_LIST } from "../../canon/account-use.js";
import type { OwnerBillingSetting } from "../../canon/owner-billing.js";
import { ROUTING_KINDS } from "../../canon/routing-kinds.js";
import { normalizeRouterUpstreamRootUrl, readRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { guardRouterManagementFetch } from "../../gateway/router-panel/management-hold.js";
import { resolveRouterManagementUsageKey } from "../../gateway/router-panel/usage-key.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { RouterManagementView } from "../providers/router-provider.types.js";
import { getProvider, type ProviderRecord } from "../providers/store.js";
import {
  getAdapterSnapshots,
  getVirtualAccountAdapter,
  redactVirtualAccountDisplay,
  virtualAccountProfileId,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountDisplay,
  type VirtualAccountDisplayStatus,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import {
  readMigratedModelRefs,
  readMigratedProfiles,
  readVirtualAccountMigrationMarker,
  readVirtualAccountSavedChoicesMarker,
  VIRTUAL_ACCOUNT_SAVED_CHOICES_CURRENT_VERSION,
  writeMigratedModelRefs,
  writeMigratedProfiles,
  writeVirtualAccountMigrationMarker,
  writeVirtualAccountSavedChoicesMarker,
} from "../routing/migration-redirects.js";
import { plainConnectionServes } from "../routing/plain-connection-serves.js";
import {
  listAccountPools,
  readDefaultAccountPool,
  rewriteProfilesInAccountPools,
  rewriteStrategyModelsInAccountPools,
  seedDefaultAccountPoolFromLegacy,
} from "../routing/pools-store.js";
import {
  isRoutingStoreReadable,
  readRoutingTable,
  retargetRoutingReferences,
  type RoutingReferenceRewrite,
} from "../routing/store.js";
import {
  applySavedChoicesConfigRewrite,
  buildMigratedModelRefPlan,
  buildSavedChoicesRoutingRewrite,
  rewriteHarnessAgentsSavedChoices,
  rewriteMigratedModelChain,
  modelRefsOfProviders,
  planHasAccountsOf,
  profileRefsOfRouters,
  type MigratedModelRefPlan,
} from "./migrate-saved-choices.js";
import { resolveStoredProfileOwnerBilling } from "./owner-billing-read.js";
import { readAccountPlace, servedKindsOfStoredProfile, storedProfileCanBill } from "./routability.js";
import {
  dropUnmovedSwitchOffChanges,
  routerSwitchOffFinished,
  saveRouterSwitchOffChanges,
} from "./router-switch-off.js";
import { ensureAuthProfileStore, loadAuthProfileStoreForAgent, updateAuthProfileStoreWithLock } from "./store.js";
import type { AccountKindPlaces, ApiKeyCredential, AuthProfileStore, VirtualAccountCredential } from "./types.js";
import { isVirtualAccountCredential, parseAccountKind } from "./virtual-account-fields.js";

const log = createSubsystemLogger("virtual-account-migration");

/** Non-operator credential metadata marking that unpinned router default-off has already been applied once. */
export const ROUTER_UNPINNED_DEFAULT_OFF_KEY = "routerUnpinnedDefaultOff";

/**
 * Durable pending-repair marker written atomically alongside `ROUTER_UNPINNED_DEFAULT_OFF_KEY`
 * in `auth-profiles.json`. Kept set across syncs and gateway restarts until every saved-choice
 * write (`migrated_model_refs`, `routing.db`, `account_pools`, `1p.json`, `agent_harness`) succeeds.
 */
export const ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY = "routerSavedChoicesRepairPending";

const LEGACY_DERIVED_FROM_KEY = "routerDerivedFrom";
const LEGACY_DERIVED_PREFIX_KEY = "routerPrefix";
const LEGACY_DERIVED_REF_KEY = "routerRef";
const DEFAULT_CLIPROXY_LABEL = "CLIProxyAPI";
const LIVE_MIGRATION_READ_TIMEOUT_MS = 10_000;
const ANTIGRAVITY_CEILING_RE = /^(?<base>.+?)-(?<suffix>high|xhigh)$/iu;

const SIGN_IN_BASE_KINDS: readonly RoutableKind[] = ["chat", "image-description", "pdf-reading"];
const CODEX_SIGN_IN_KINDS: readonly RoutableKind[] = ["chat", "image-description", "pdf-reading", "image-generation"];
const API_BASE_KINDS: readonly RoutableKind[] = ["chat", "judgement", "image-description", "pdf-reading"];
const OPENAI_API_KINDS: readonly RoutableKind[] = [
  "chat",
  "judgement",
  "image-description",
  "pdf-reading",
  "image-generation",
  "embedding",
];
const GOOGLE_API_KINDS: readonly RoutableKind[] = [
  "chat",
  "judgement",
  "image-description",
  "video-description",
  "pdf-reading",
  "embedding",
];

const API_KEY_UPSTREAM_PROVIDER_MAP: Readonly<Record<string, string>> = {
  claude: "anthropic",
  anthropic: "anthropic",
  codex: "openai",
  openai: "openai",
  gemini: "google",
  "gemini-cli": "google",
  google: "google",
  aistudio: "google",
  vertex: "google",
  xai: "xai",
  "x-ai": "xai",
  grok: "xai",
  groq: "groq",
  kimi: "moonshot",
  moonshot: "moonshot",
  mistral: "mistral",
  deepseek: "deepseek",
  openrouter: "openrouter",
  zai: "zai",
  minimax: "minimax",
  together: "together",
  fireworks: "fireworks",
  perplexity: "perplexity",
  cerebras: "cerebras",
};

function mapCachedUpstream(rawType: string, isSignIn: boolean): { provider: string; accountKind: AccountKind } {
  const type = rawType.trim().toLowerCase();
  if (type === "antigravity") {
    return { provider: "google-antigravity", accountKind: "subscription" };
  }
  if (isSignIn) {
    if (type === "claude") {
      return { provider: "anthropic", accountKind: "subscription" };
    }
    if (type === "codex") {
      return { provider: "openai-codex", accountKind: "subscription" };
    }
    if (type === "gemini" || type === "gemini-cli") {
      return { provider: "google-gemini-cli", accountKind: "subscription" };
    }
    if (type === "kimi") {
      return { provider: "kimi", accountKind: "subscription" };
    }
    if (type === "xai" || type === "grok") {
      return { provider: "xai", accountKind: "subscription" };
    }
  }
  const apiProvider = Object.hasOwn(API_KEY_UPSTREAM_PROVIDER_MAP, type)
    ? API_KEY_UPSTREAM_PROVIDER_MAP[type]
    : undefined;
  if (apiProvider) {
    return { provider: apiProvider, accountKind: "api" };
  }
  return { provider: "cliproxy", accountKind: "api" };
}

function servedKindsForUpstream(provider: string, accountKind: AccountKind): RoutableKind[] {
  if (accountKind === "subscription") {
    return provider === "openai-codex" ? [...CODEX_SIGN_IN_KINDS] : [...SIGN_IN_BASE_KINDS];
  }
  if (provider === "openai") {
    return [...OPENAI_API_KINDS];
  }
  if (provider === "google") {
    return [...GOOGLE_API_KINDS];
  }
  return [...API_BASE_KINDS];
}

function normalizeAntigravityModels(plainModels: readonly string[]): {
  servedModels: string[];
  wireModelIds?: Record<string, string>;
} {
  const plainSet = new Set(plainModels.map((id) => id.toLowerCase()));
  const ceilingCountsByBase = new Map<string, number>();
  for (const id of plainModels) {
    const match = ANTIGRAVITY_CEILING_RE.exec(id);
    const base = match?.groups?.base?.toLowerCase();
    if (base) {
      ceilingCountsByBase.set(base, (ceilingCountsByBase.get(base) ?? 0) + 1);
    }
  }
  const servedModels: string[] = [];
  const wireModelIds: Record<string, string> = {};
  for (const wireId of plainModels) {
    const match = ANTIGRAVITY_CEILING_RE.exec(wireId);
    const base = match?.groups?.base;
    const canCanonicalize =
      Boolean(base) && !plainSet.has(base!.toLowerCase()) && ceilingCountsByBase.get(base!.toLowerCase()) === 1;
    const canonicalId = canCanonicalize ? base! : wireId;
    servedModels.push(canonicalId);
    if (canonicalId !== wireId) {
      wireModelIds[canonicalId] = wireId;
    }
  }
  return {
    servedModels,
    ...(Object.keys(wireModelIds).length > 0 ? { wireModelIds } : {}),
  };
}

/**
 * Convert a stripped cached `RouterManagementView` into normalized `VirtualAccountSnapshot`
 * records using the canonical D-1203 upstream mapping.
 */
export function snapshotsFromRouterManagementView(
  view: RouterManagementView,
  opts?: {
    label?: string;
    knownPrefixesByRef?: Readonly<Record<string, string>>;
    operatorScoped?: boolean;
  },
): VirtualAccountSnapshot[] {
  const label = opts?.label?.trim() || DEFAULT_CLIPROXY_LABEL;
  const operatorScoped = opts?.operatorScoped !== false;
  const livePrefixes = new Set(view.accounts.map((a) => a.prefix?.trim()).filter((p): p is string => Boolean(p)));
  const sharedPrefixes = new Set(view.sharedPrefixes ?? []);
  const snapshots: VirtualAccountSnapshot[] = [];

  for (const account of view.accounts) {
    const mapped = mapCachedUpstream(account.type, account.signIn);
    const livePrefix = account.prefix?.trim();
    const carriedPrefix =
      !livePrefix && account.models.length === 0 ? opts?.knownPrefixesByRef?.[account.ref]?.trim() : undefined;
    const prefix =
      livePrefix ||
      (carriedPrefix && !livePrefixes.has(carriedPrefix) && !sharedPrefixes.has(carriedPrefix)
        ? carriedPrefix
        : undefined);
    const plainModels = prefix
      ? account.models.map((m) => m.id).filter((id) => !id.startsWith(`${prefix}/`)) // path-comparison-allow: router account prefix, not a filesystem path
      : account.models.map((m) => m.id);
    const normalized =
      mapped.provider === "google-antigravity"
        ? normalizeAntigravityModels(plainModels)
        : { servedModels: plainModels };
    const status: VirtualAccountDisplayStatus = account.disabled
      ? "disabled_upstream"
      : account.requiresSignIn
        ? "sign_in_failed"
        : normalized.servedModels.length === 0
          ? "not_serving"
          : "active";
    const rawDisplay: VirtualAccountDisplay = {
      ...(account.signIn && account.email ? { email: account.email } : {}),
      ...(account.signIn && account.plan ? { plan: account.plan } : {}),
      status,
    };
    const display = redactVirtualAccountDisplay(rawDisplay, { operatorScoped });
    snapshots.push({
      provider: mapped.provider,
      accountKind: mapped.accountKind,
      ref: account.ref,
      ...(prefix ? { prefix } : {}),
      servedModels: normalized.servedModels,
      servedKinds: servedKindsForUpstream(mapped.provider, mapped.accountKind),
      ...(normalized.wireModelIds ? { wireModelIds: normalized.wireModelIds } : {}),
      ...(display ? { display } : {}),
      label,
      observedAt: view.observedAt,
      ...(account.nextRetryAt !== undefined ? { nextRetryAt: account.nextRetryAt } : {}),
    });
  }
  return snapshots;
}

export type LegacyRouterDerivedEntry = {
  profileId: string;
  credential: ApiKeyCredential;
  connectionProfileId: string;
  connectionProvider: string;
  prefix: string;
  ref?: string;
};

/** True when a stored credential carries the legacy pre-Phase-2 `metadata.routerDerivedFrom` marker. */
export function hasLegacyRouterDerivedMarker(credential: unknown): boolean {
  const metadata = (credential as { metadata?: { routerDerivedFrom?: unknown } } | undefined)?.metadata;
  return typeof metadata?.routerDerivedFrom === "string" && metadata.routerDerivedFrom.trim().length > 0;
}

/**
 * True when `profileId` is an unmigrated legacy pre-Phase-2 router-derived profile
 * (`api_key` carrying `metadata.routerDerivedFrom` pointing to a sibling non-derived connection
 * profile on the same provider). Used strictly by offline-upgrade migration & sync reconciliation.
 */
export function hasLegacyRouterDerivedLink(
  profiles: Readonly<Record<string, unknown>> | undefined,
  profileId: string,
): boolean {
  if (!profiles || !Object.hasOwn(profiles, profileId)) {
    return false;
  }
  const entry = profiles[profileId] as
    | { type?: unknown; provider?: unknown; metadata?: { routerDerivedFrom?: unknown } }
    | undefined;
  if (!entry || entry.type !== "api_key" || typeof entry.provider !== "string") {
    return false;
  }
  const from = typeof entry.metadata?.routerDerivedFrom === "string" ? entry.metadata.routerDerivedFrom.trim() : "";
  if (!from || from === profileId || !Object.hasOwn(profiles, from)) {
    return false;
  }
  const parent = profiles[from] as { type?: unknown; provider?: unknown } | undefined;
  if (
    !parent ||
    parent.type !== "api_key" ||
    typeof parent.provider !== "string" ||
    hasLegacyRouterDerivedMarker(parent)
  ) {
    return false;
  }
  return parent.provider.trim().toLowerCase() === entry.provider.trim().toLowerCase();
}

/**
 * Find every legacy router-derived profile (`provider: "cliproxy"` or router connection
 * carrying `metadata.routerDerivedFrom` + `metadata.routerPrefix` without `via`).
 */
export function listLegacyRouterDerivedProfiles(store: AuthProfileStore): LegacyRouterDerivedEntry[] {
  const profiles = store.profiles ?? {};
  const entries: LegacyRouterDerivedEntry[] = [];
  for (const [profileId, credential] of Object.entries(profiles)) {
    if (credential.type !== "api_key" || isVirtualAccountCredential(credential)) {
      continue;
    }
    if (!hasLegacyRouterDerivedLink(profiles as Record<string, unknown>, profileId)) {
      continue;
    }
    const from = credential.metadata?.[LEGACY_DERIVED_FROM_KEY]?.trim();
    const prefix = credential.metadata?.[LEGACY_DERIVED_PREFIX_KEY]?.trim();
    if (!from || !prefix) {
      continue;
    }
    const parent = profiles[from];
    if (!parent || parent.type !== "api_key") {
      continue;
    }
    const ref = credential.metadata?.[LEGACY_DERIVED_REF_KEY]?.trim() || undefined;
    entries.push({
      profileId,
      credential,
      connectionProfileId: from,
      connectionProvider: normalizeProviderIdForAuth(parent.provider),
      prefix,
      ...(ref ? { ref } : {}),
    });
  }
  return entries;
}

/** True when `store` still contains at least one unmigrated legacy router-derived profile. */
export function hasLegacyRouterDerivedProfiles(store: AuthProfileStore): boolean {
  return listLegacyRouterDerivedProfiles(store).length > 0;
}

/**
 * Place a router connection's own unpinned profile (`cliproxy:default`) `not_routable`
 * for automatic routing and failover by default once synced individual accounts exist,
 * while still allowing connection Test or an explicit operator switch-on later.
 */
export function placeConnectionUnpinnedOffByDefault(
  store: AuthProfileStore,
  connectionProfileId: string,
  opts?: { force?: boolean },
): boolean {
  const connection = store.profiles?.[connectionProfileId];
  if (!connection || connection.type !== "api_key") {
    return false;
  }
  if (!opts?.force && connection.metadata?.[ROUTER_UNPINNED_DEFAULT_OFF_KEY] === "1") {
    return false;
  }
  let changed = false;
  store.accountPlace ??= {};
  if (store.accountPlace[connectionProfileId] !== "not_routable") {
    store.accountPlace[connectionProfileId] = "not_routable";
    changed = true;
  }
  const existingKindRecord = store.accountKindPlaces?.[connectionProfileId];
  const nextPlaces: Partial<Record<Exclude<RoutableKind, "chat">, AccountPlace>> = {
    ...existingKindRecord?.places,
  };
  const servedNonChat = servedKindsOfStoredProfile(store, connectionProfileId).filter(
    (k): k is Exclude<RoutableKind, "chat"> => k !== "chat",
  );
  const allNonChat = new Set<Exclude<RoutableKind, "chat">>([
    ...servedNonChat,
    ...(Object.keys(nextPlaces) as Array<Exclude<RoutableKind, "chat">>),
  ]);
  for (const kind of allNonChat) {
    if (nextPlaces[kind] !== "not_routable") {
      nextPlaces[kind] = "not_routable";
      changed = true;
    }
  }
  if (allNonChat.size > 0 || existingKindRecord) {
    store.accountKindPlaces = {
      ...store.accountKindPlaces,
      [connectionProfileId]: {
        ...(existingKindRecord?.stepOpenAt !== undefined ? { stepOpenAt: existingKindRecord.stepOpenAt } : {}),
        ...(existingKindRecord?.everyUseWaits ? { everyUseWaits: true as const } : {}),
        ...(existingKindRecord?.settledAt !== undefined ? { settledAt: existingKindRecord.settledAt } : {}),
        places: nextPlaces,
      },
    };
  }
  if (
    connection.metadata?.[ROUTER_UNPINNED_DEFAULT_OFF_KEY] !== "1" ||
    connection.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY] !== "1"
  ) {
    store.profiles[connectionProfileId] = {
      ...connection,
      metadata: {
        ...connection.metadata,
        [ROUTER_UNPINNED_DEFAULT_OFF_KEY]: "1",
        [ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY]: "1",
      },
    };
    changed = true;
  }
  return changed;
}

/** True when a router connection still has an unfinished saved-choice repair pending replay. */
export function hasPendingSavedChoicesRepair(store: AuthProfileStore, connectionProfileId: string): boolean {
  const connection = store.profiles?.[connectionProfileId];
  return Boolean(
    connection &&
    connection.type === "api_key" &&
    connection.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY] === "1",
  );
}

/** List every router connection profile ID in `store` with a durable pending saved-choice repair. */
export function listPendingSavedChoicesRepairConnections(store: AuthProfileStore): string[] {
  const out: string[] = [];
  for (const [profileId, cred] of Object.entries(store.profiles ?? {})) {
    if (cred.type === "api_key" && cred.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY] === "1") {
      out.push(profileId);
    }
  }
  return out;
}

/** What a plan needs to know of the pools: who is in one, and the Default Pool's order. */
export function pooledAccounts(): {
  pooledProfileIds?: ReadonlySet<string>;
  defaultPoolAccountOrder?: readonly string[];
} {
  const pools = listAccountPools();
  return {
    defaultPoolAccountOrder: readDefaultAccountPool()?.accountOrder,
    ...(pools.length > 0 ? { pooledProfileIds: new Set(pools.flatMap((pool) => pool.accountOrder)) } : {}),
  };
}

/**
 * Finishes each waiting router whose plain connection the operator has turned back on where it serves: nothing more
 * moves, its mark is cleared, and its notice keeps only what had moved before that. A failure leaves the mark for the
 * next try.
 */
export async function finishRoutersTurnedBackOn(store: AuthProfileStore, agentDir?: string): Promise<void> {
  for (const connectionProfileId of listPendingSavedChoicesRepairConnections(store)) {
    if (!plainConnectionServes(store, connectionProfileId)) {
      continue;
    }
    try {
      const profileMap = readMigratedProfiles();
      const plan = buildMigratedModelRefPlan({
        store,
        connectionProfileIds: [connectionProfileId],
        ...pooledAccounts(),
      });
      await dropUnmovedSwitchOffChanges({
        connectionProfileId,
        store,
        plan,
        profileMap,
        routing: buildSavedChoicesRoutingRewrite({ profileMap, plan, rewriteHarnessPool: () => undefined }),
      });
      await clearPendingSavedChoicesRepair({
        ...(agentDir ? { agentDir } : {}),
        connectionProfileIds: [connectionProfileId],
      });
    } catch (err) {
      log.warn(`evt=router_turned_back_on_unfinished connection=${connectionProfileId} err=${String(err)}`);
    }
  }
}

/** Whether a router still waits, read from the store as it is now, for a caller that awaited since it read its copy. */
export function isSavedChoicesRepairPendingNow(connectionProfileId: string, agentDir?: string): boolean {
  const store = agentDir
    ? loadAuthProfileStoreForAgent(agentDir, { allowKeychainPrompt: false })
    : ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  return hasPendingSavedChoicesRepair(store, connectionProfileId);
}

/**
 * Clear `ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY` on the named connection profiles after every
 * saved-choice repair write has durably succeeded, and ring what those routers' switch-offs changed.
 * Returns false if the store update failed.
 */
export async function clearPendingSavedChoicesRepair(params: {
  agentDir?: string;
  connectionProfileIds: readonly string[];
}): Promise<boolean> {
  const targets = new Set(params.connectionProfileIds.map((id) => id.trim()).filter(Boolean));
  if (targets.size === 0) {
    return true;
  }
  const saved = await updateAuthProfileStoreWithLock({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (store) => {
      let changed = false;
      for (const profileId of targets) {
        const connection = store.profiles?.[profileId];
        if (!connection || connection.type !== "api_key") {
          continue;
        }
        if (connection.metadata?.[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY] !== "1") {
          continue;
        }
        const nextMeta = { ...connection.metadata };
        delete nextMeta[ROUTER_SAVED_CHOICES_REPAIR_PENDING_KEY];
        store.profiles[profileId] = {
          ...connection,
          metadata: nextMeta,
        };
        changed = true;
      }
      return changed;
    },
  });
  if (saved) {
    await routerSwitchOffFinished();
  }
  return Boolean(saved);
}

/**
 * Build the unambiguous `<connectionProvider>/<model>` -> `<upstreamProvider>/<canonicalModel>`
 * redirect map from verified migrated accounts. Models served by more than one upstream provider
 * are omitted so migration never silently moves an ambiguous ref onto the wrong service.
 */
export function buildUnambiguousMigratedModelRefs(params: {
  connectionProvider: string;
  connectionProfileId?: string;
  accounts: ReadonlyArray<{
    provider: string;
    prefix: string;
    profileId?: string;
    servedModels: readonly string[];
    wireModelIds?: Readonly<Record<string, string>>;
  }>;
}): Record<string, string> {
  const connProvider = normalizeProviderIdForAuth(params.connectionProvider);
  if (!connProvider) {
    return {};
  }
  const connId = params.connectionProfileId?.trim() || undefined;
  const candidatesByOld = new Map<string, { displayOld: string; bareTargets: Map<string, string> }>();
  const addCandidate = (oldRef: string, bareTarget: string, pinnedTarget: string) => {
    if (!oldRef || !bareTarget || oldRef.toLowerCase() === bareTarget.toLowerCase()) {
      return;
    }
    const key = oldRef.toLowerCase();
    let bucket = candidatesByOld.get(key);
    if (!bucket) {
      bucket = { displayOld: oldRef, bareTargets: new Map() };
      candidatesByOld.set(key, bucket);
    }
    const bareKey = bareTarget.toLowerCase();
    if (!bucket.bareTargets.has(bareKey)) {
      bucket.bareTargets.set(bareKey, pinnedTarget);
    }
  };

  for (const account of params.accounts) {
    const upstream = normalizeProviderIdForAuth(account.provider);
    if (!upstream || upstream === connProvider) {
      continue;
    }
    const prefix = account.prefix.trim();
    const profileId = account.profileId?.trim() || undefined;
    for (const canonicalModel of account.servedModels) {
      const canonical = canonicalModel.trim();
      if (!canonical) {
        continue;
      }
      const bareTarget = `${upstream}/${canonical}`;
      const pinnedTarget = profileId ? `${bareTarget}@${profileId}` : bareTarget;
      addCandidate(`${connProvider}/${canonical}`, bareTarget, pinnedTarget);
      if (connId && profileId) {
        addCandidate(`${connProvider}/${canonical}@${connId}`, bareTarget, pinnedTarget);
      }
      if (prefix) {
        addCandidate(`${connProvider}/${prefix}/${canonical}`, bareTarget, pinnedTarget);
      }
      const wire = account.wireModelIds?.[canonical]?.trim();
      if (wire && wire !== canonical) {
        addCandidate(`${connProvider}/${wire}`, bareTarget, pinnedTarget);
        if (connId && profileId) {
          addCandidate(`${connProvider}/${wire}@${connId}`, bareTarget, pinnedTarget);
        }
        if (prefix) {
          addCandidate(`${connProvider}/${prefix}/${wire}`, bareTarget, pinnedTarget);
        }
      }
    }
  }

  const out: Record<string, string> = {};
  for (const { displayOld, bareTargets } of candidatesByOld.values()) {
    if (bareTargets.size === 1) {
      const [only] = [...bareTargets.values()];
      if (only) {
        out[displayOld] = only;
      }
    }
  }
  return out;
}

type ResolvedMigrationTarget = {
  verified: boolean;
  provider: string;
  accountKind: AccountKind;
  servedModels: string[];
  servedKinds: RoutableKind[];
  wireModelIds?: Record<string, string>;
  display?: VirtualAccountDisplay;
  ref: string;
  prefix: string;
  adapter: string;
  label: string;
};

export type SnapshotEvidenceSource = "live" | "cache";

function matchLegacyEntryToSnapshot(
  entry: LegacyRouterDerivedEntry,
  snapshots: readonly VirtualAccountSnapshot[],
): VirtualAccountSnapshot | undefined {
  if (entry.ref) {
    // When an explicit routerRef is stored, never fall through to prefix matching
    // so a different account reusing the same prefix cannot inherit the old account's consent/billing.
    return snapshots.find((s) => s.ref === entry.ref);
  }
  const byPrefix = snapshots.filter((s) => s.prefix?.trim() === entry.prefix);
  return byPrefix.length === 1 ? byPrefix[0] : undefined;
}

function resolveMigrationTarget(
  entry: LegacyRouterDerivedEntry,
  snapshots: readonly VirtualAccountSnapshot[],
  adapterId: string,
): ResolvedMigrationTarget {
  const matched = matchLegacyEntryToSnapshot(entry, snapshots);
  if (matched) {
    const parsedKind = parseAccountKind(matched.accountKind);
    const normalizedProvider = normalizeProviderIdForAuth(matched.provider);
    const connectionProvider = normalizeProviderIdForAuth(entry.connectionProvider);
    const normalizedAdapter = normalizeProviderIdForAuth(adapterId);
    // An unknown/unmapped credential type falls back to the connection/adapter provider
    // (e.g. `cliproxy`/`api`); treat it as unverified so it stays held and never inherits consent.
    const isUnmappedFallback = Boolean(
      (connectionProvider && normalizedProvider === connectionProvider) ||
      (normalizedAdapter && normalizedProvider === normalizedAdapter) ||
      normalizedProvider === "cliproxy",
    );
    const verified = Boolean(parsedKind && normalizedProvider && !isUnmappedFallback);
    if (verified && parsedKind) {
      const display: VirtualAccountDisplay | undefined = (() => {
        const base = matched.display ? { ...matched.display } : {};
        if (matched.servedModels.length === 0 && (!base.status || base.status === "active")) {
          base.status = "not_serving";
        }
        return Object.keys(base).length > 0 ? base : undefined;
      })();
      return {
        verified: true,
        provider: normalizedProvider,
        accountKind: parsedKind,
        servedModels: [...matched.servedModels],
        servedKinds: [...matched.servedKinds],
        ...(matched.wireModelIds && Object.keys(matched.wireModelIds).length > 0
          ? { wireModelIds: { ...matched.wireModelIds } }
          : {}),
        ...(display ? { display } : {}),
        ref: matched.ref.trim() || entry.ref || entry.prefix,
        prefix: matched.prefix?.trim() || entry.prefix,
        adapter: adapterId,
        label: matched.label.trim() || DEFAULT_CLIPROXY_LABEL,
      };
    }
    // Matched a known row whose upstream type or accountKind could not be verified: fail closed.
    return {
      verified: false,
      provider: entry.connectionProvider || "cliproxy",
      accountKind: "api",
      servedModels: [],
      servedKinds: ["chat"],
      display: { status: "not_serving" },
      ref: matched.ref.trim() || entry.ref || entry.prefix,
      prefix: matched.prefix?.trim() || entry.prefix,
      adapter: adapterId,
      label: matched.label.trim() || DEFAULT_CLIPROXY_LABEL,
    };
  }

  // Fail closed: upstream provider or canon accountKind could not be verified.
  return {
    verified: false,
    provider: entry.connectionProvider || "cliproxy",
    accountKind: "api",
    servedModels: [],
    servedKinds: ["chat"],
    display: { status: "not_serving" },
    ref: entry.ref || entry.prefix,
    prefix: entry.prefix,
    adapter: adapterId,
    label: DEFAULT_CLIPROXY_LABEL,
  };
}

function capturePreMigrationBillingState(store: AuthProfileStore, oldProfileId: string, connectionProfileId: string) {
  const preStoredChatPlace = store.accountPlace?.[oldProfileId];
  const preKindPlaces = store.accountKindPlaces?.[oldProfileId];
  const preAccountYes = store.accountYes?.[oldProfileId];
  const preOwnOwnerBilling = store.ownerBilling?.[oldProfileId];
  const preParentOwnerBilling = store.ownerBilling?.[connectionProfileId];
  const preEffectiveOwnerBilling = resolveStoredProfileOwnerBilling(store, oldProfileId);
  const preCanBill = storedProfileCanBill(store, oldProfileId);
  const preEffectivePlaces = new Map<RoutableKind, AccountPlace | undefined>();
  const kindsToCheck = new Set<RoutableKind>([
    ...ROUTING_KINDS,
    ...((Object.keys(preKindPlaces?.places ?? {}) as RoutableKind[]) ?? []),
  ]);
  for (const kind of kindsToCheck) {
    preEffectivePlaces.set(kind, readAccountPlace(store, oldProfileId, kind));
  }
  return {
    preStoredChatPlace,
    preKindPlaces,
    preAccountYes,
    preOwnOwnerBilling,
    preParentOwnerBilling,
    preEffectiveOwnerBilling,
    preCanBill,
    preEffectivePlaces,
  };
}

function migrateOwnerBillingEntry(params: {
  preOwnOwnerBilling: OwnerBillingSetting | undefined;
  preParentOwnerBilling: OwnerBillingSetting | undefined;
  preEffectiveOwnerBilling: ReturnType<typeof resolveStoredProfileOwnerBilling>;
}): OwnerBillingSetting | undefined {
  const { preOwnOwnerBilling, preParentOwnerBilling, preEffectiveOwnerBilling } = params;
  // Explicit pay_per_use on the profile or inherited from parent MUST stay pay_per_use
  // (check parent directly too so startup migration without an in-memory RouterManagementView
  // never loses an inherited pay_per_use setting).
  const parentPayPerUseDefault =
    !preOwnOwnerBilling?.default && preParentOwnerBilling?.default?.mode === "pay_per_use"
      ? preParentOwnerBilling.default
      : undefined;
  if (preEffectiveOwnerBilling.mode === "pay_per_use" || parentPayPerUseDefault) {
    if (preOwnOwnerBilling?.default?.mode === "pay_per_use") {
      return structuredClone(preOwnOwnerBilling);
    }
    const inheritedDefault =
      parentPayPerUseDefault ??
      (preParentOwnerBilling?.default?.mode === "pay_per_use" ? preParentOwnerBilling.default : undefined);
    if (inheritedDefault) {
      return {
        ...(preOwnOwnerBilling ? structuredClone(preOwnOwnerBilling) : {}),
        default: structuredClone(inheritedDefault),
      };
    }
  }
  // Carry forward any parent per-model pay_per_use overrides when the profile had no own override for them.
  const inheritedPayPerUseModels: NonNullable<OwnerBillingSetting["models"]> = {};
  if (!preOwnOwnerBilling?.cleared && preParentOwnerBilling?.models) {
    const ownLower = new Set(Object.keys(preOwnOwnerBilling?.models ?? {}).map((k) => k.trim().toLowerCase()));
    for (const [modelKey, entry] of Object.entries(preParentOwnerBilling.models)) {
      if (entry.mode === "pay_per_use" && !ownLower.has(modelKey.trim().toLowerCase())) {
        // The setting carries over; a yes was for the model on the connection's own account, so this one asks.
        const { yes: _connectionYes, ...setting } = structuredClone(entry);
        inheritedPayPerUseModels[modelKey] = setting;
      }
    }
  }
  const hasInheritedModels = Object.keys(inheritedPayPerUseModels).length > 0;
  if (preOwnOwnerBilling || hasInheritedModels) {
    const base = preOwnOwnerBilling ? structuredClone(preOwnOwnerBilling) : {};
    if (hasInheritedModels) {
      base.models = { ...inheritedPayPerUseModels, ...base.models };
    }
    return base;
  }
  return undefined;
}

export type StoreMigrationResult = {
  changed: boolean;
  migratedProfiles: Record<string, string>;
  migratedModelRefs: Record<string, string>;
  migratedNewIds: string[];
  failedClosedIds: string[];
  deferredProfileIds: string[];
  skippedOfflineConnections: string[];
  preMigrationOrder?: Record<string, string[]>;
};

/**
 * Pure atomic in-memory store transform for migrating legacy `cliproxy:aN` profiles
 * in `auth-profiles.json` to `<upstreamProvider>:via:<adapter>:<prefix>`.
 *
 * Connections absent from `snapshotsByConnection` are treated as offline and left
 * 100% untouched. Connections backed only by non-authoritative cached evidence
 * (`snapshotSourceByConnection[id] === "cache"`) defer any legacy profile absent
 * from the cache so an empty/partial cache never deletes or synthesizes rows offline.
 */
export function applyVirtualAccountMigrationToStore(
  store: AuthProfileStore,
  params: {
    snapshotsByConnection: Readonly<Record<string, readonly VirtualAccountSnapshot[] | undefined>>;
    snapshotSourceByConnection?: Readonly<Record<string, SnapshotEvidenceSource | undefined>>;
    adapterIdByConnection?: Readonly<Record<string, string>>;
    now?: number;
  },
): StoreMigrationResult {
  const now = params.now ?? Date.now();
  const legacyEntries = listLegacyRouterDerivedProfiles(store);
  const result: StoreMigrationResult = {
    changed: false,
    migratedProfiles: {},
    migratedModelRefs: {},
    migratedNewIds: [],
    failedClosedIds: [],
    deferredProfileIds: [],
    skippedOfflineConnections: [],
    ...(store.order ? { preMigrationOrder: structuredClone(store.order) } : {}),
  };

  if (legacyEntries.length === 0) {
    return result;
  }

  const byConnection = new Map<string, LegacyRouterDerivedEntry[]>();
  for (const entry of legacyEntries) {
    const bucket = byConnection.get(entry.connectionProfileId) ?? [];
    bucket.push(entry);
    byConnection.set(entry.connectionProfileId, bucket);
  }

  for (const [connectionProfileId, entries] of byConnection) {
    const snapshots = params.snapshotsByConnection[connectionProfileId];
    if (!snapshots) {
      // Offline-boot safety: never drop or modify accounts when router metadata is unreachable.
      result.skippedOfflineConnections.push(connectionProfileId);
      continue;
    }
    const source: SnapshotEvidenceSource = params.snapshotSourceByConnection?.[connectionProfileId] ?? "live";
    const parent = store.profiles[connectionProfileId];
    if (!parent || parent.type !== "api_key" || !parent.keyRef) {
      result.skippedOfflineConnections.push(connectionProfileId);
      continue;
    }
    const adapterId =
      params.adapterIdByConnection?.[connectionProfileId]?.trim().toLowerCase() ||
      normalizeProviderIdForAuth(parent.provider) ||
      "cliproxy";

    const verifiedAccountsForModelRefs: Array<{
      provider: string;
      prefix: string;
      profileId?: string;
      servedModels: readonly string[];
      wireModelIds?: Readonly<Record<string, string>>;
    }> = [];

    // Capture every pre-migration billing/place snapshot BEFORE mutating store.
    const preStates = new Map(
      entries.map((entry) => [
        entry.profileId,
        capturePreMigrationBillingState(store, entry.profileId, connectionProfileId),
      ]),
    );

    let migratedForConnection = 0;
    let deferredForConnection = false;

    for (const entry of entries) {
      const target = resolveMigrationTarget(entry, snapshots, adapterId);
      // Non-authoritative cache evidence (empty, partial, or unknown/unverified type while offline)
      // must never destroy or fail-close legacy rows; defer untouched until an authoritative live read.
      if (source === "cache" && !target.verified) {
        result.deferredProfileIds.push(entry.profileId);
        deferredForConnection = true;
        continue;
      }

      const newProfileId = virtualAccountProfileId(target.provider, target.adapter, target.prefix);

      // Guard against overwriting an unrelated hand-made profile.
      const existingAtNew = store.profiles[newProfileId];
      if (
        existingAtNew &&
        newProfileId !== entry.profileId &&
        !(
          isVirtualAccountCredential(existingAtNew) &&
          existingAtNew.via.connectionProfileId === connectionProfileId &&
          existingAtNew.via.ref === target.ref
        )
      ) {
        log.warn(
          `evt=virtual_account_migration_collision oldProfileId=${entry.profileId} newProfileId=${newProfileId}`,
        );
        continue;
      }

      const pre = preStates.get(entry.profileId)!;
      const nextOwnerBilling = migrateOwnerBillingEntry({
        preOwnOwnerBilling: pre.preOwnOwnerBilling,
        preParentOwnerBilling: pre.preParentOwnerBilling,
        preEffectiveOwnerBilling: pre.preEffectiveOwnerBilling,
      });

      // Hard billing invariant: pay_per_use or unverified accounts MUST NOT turn into flat-rate/subscription.
      const agentClearedBilling = Boolean(pre.preOwnOwnerBilling?.cleared && !pre.preOwnOwnerBilling?.default);
      const isPayPerUse =
        nextOwnerBilling?.default?.mode === "pay_per_use" || pre.preEffectiveOwnerBilling.mode === "pay_per_use";
      const effectiveAccountKind: AccountKind =
        !target.verified || isPayPerUse || agentClearedBilling ? "api" : target.accountKind;

      const baseCred: VirtualAccountCredential = {
        type: "api_key",
        provider: target.provider,
        keyRef: { ...parent.keyRef },
        accountKind: effectiveAccountKind,
        servedModels: [...target.servedModels],
        servedKinds: [...target.servedKinds],
        ...(target.wireModelIds ? { wireModelIds: { ...target.wireModelIds } } : {}),
        ...(target.display ? { display: { ...target.display } } : {}),
        via: {
          adapter: target.adapter,
          connectionProfileId,
          prefix: target.prefix,
          ref: target.ref,
          label: target.label,
        },
      };
      // Carry forward operator-authored metadata (custom displayName, etc.) without legacy routerDerived* markers.
      const migratedCred = carryForwardOperatorMetadata(entry.credential, baseCred);

      // Write new profile and delete old profile.
      store.profiles[newProfileId] = migratedCred;
      if (newProfileId !== entry.profileId) {
        delete store.profiles[entry.profileId];
      }

      // Carry forward ownerBilling.
      if (nextOwnerBilling) {
        store.ownerBilling = { ...store.ownerBilling, [newProfileId]: nextOwnerBilling };
      }
      if (store.ownerBilling && newProfileId !== entry.profileId) {
        delete store.ownerBilling[entry.profileId];
      }

      // Hard billing invariant for chat place: held, pay_per_use without consent, agent-cleared, or unverified stays not_routable.
      const chatLackedConsent = pre.preCanBill && store.accountYesSince !== undefined && !pre.preAccountYes?.chat;
      const chatMustStayHeld =
        !target.verified ||
        agentClearedBilling ||
        pre.preStoredChatPlace === "not_routable" ||
        pre.preEffectivePlaces.get("chat") === "not_routable" ||
        chatLackedConsent;
      if (chatMustStayHeld) {
        store.accountPlace = { ...store.accountPlace, [newProfileId]: "not_routable" };
      } else if (pre.preStoredChatPlace !== undefined) {
        store.accountPlace = { ...store.accountPlace, [newProfileId]: pre.preStoredChatPlace };
      }
      if (store.accountPlace && newProfileId !== entry.profileId) {
        delete store.accountPlace[entry.profileId];
      }

      // Hard billing invariant for non-chat kind places.
      const nonChatKinds = new Set<Exclude<RoutableKind, "chat">>();
      for (const k of target.servedKinds) {
        if (k !== "chat") {
          nonChatKinds.add(k);
        }
      }
      for (const k of Object.keys(pre.preKindPlaces?.places ?? {})) {
        if (k !== "chat") {
          nonChatKinds.add(k as Exclude<RoutableKind, "chat">);
        }
      }
      const nextKindPlacesMap: Partial<Record<Exclude<RoutableKind, "chat">, AccountPlace>> = {};
      for (const kind of nonChatKinds) {
        const storedKindPlace = pre.preKindPlaces?.places?.[kind];
        const effectiveKindPlace = pre.preEffectivePlaces.get(kind);
        const kindLackedConsent = pre.preCanBill && store.accountYesSince !== undefined && !pre.preAccountYes?.[kind];
        const kindMustStayHeld =
          !target.verified ||
          agentClearedBilling ||
          storedKindPlace === "not_routable" ||
          effectiveKindPlace === "not_routable" ||
          kindLackedConsent;
        if (kindMustStayHeld) {
          nextKindPlacesMap[kind] = "not_routable";
        } else if (storedKindPlace !== undefined) {
          nextKindPlacesMap[kind] = storedKindPlace;
        }
      }
      const nextKindRecord: AccountKindPlaces | undefined =
        Object.keys(nextKindPlacesMap).length > 0 || pre.preKindPlaces || !target.verified
          ? {
              places: nextKindPlacesMap,
              ...(pre.preKindPlaces?.stepOpenAt !== undefined
                ? { stepOpenAt: pre.preKindPlaces.stepOpenAt }
                : !target.verified
                  ? { stepOpenAt: now }
                  : {}),
              ...(pre.preKindPlaces?.everyUseWaits ? { everyUseWaits: true as const } : {}),
              ...(pre.preKindPlaces?.settledAt !== undefined ? { settledAt: pre.preKindPlaces.settledAt } : {}),
            }
          : undefined;
      if (nextKindRecord) {
        store.accountKindPlaces = { ...store.accountKindPlaces, [newProfileId]: nextKindRecord };
      }
      if (store.accountKindPlaces && newProfileId !== entry.profileId) {
        delete store.accountKindPlaces[entry.profileId];
      }

      // Carry forward operator accountYes ONLY when verified (never fabricate consent; drop on fail-closed unverified).
      if (target.verified && pre.preAccountYes) {
        store.accountYes = { ...store.accountYes, [newProfileId]: structuredClone(pre.preAccountYes) };
      }
      if (store.accountYes && newProfileId !== entry.profileId) {
        delete store.accountYes[entry.profileId];
      }

      // Carry forward the account-use switches (agentUse, arcUse, unattendedUse, othersUse).
      for (const key of ACCOUNT_USE_STORE_KEY_LIST) {
        const setting = store[key]?.[entry.profileId];
        if (setting) {
          store[key] = { ...store[key], [newProfileId]: structuredClone(setting) };
          if (newProfileId !== entry.profileId) {
            delete store[key]?.[entry.profileId];
          }
        }
      }

      // Carry forward operatorDisabled (Turn off).
      if (store.operatorDisabled?.[entry.profileId]) {
        store.operatorDisabled = {
          ...store.operatorDisabled,
          [newProfileId]: structuredClone(store.operatorDisabled[entry.profileId]),
        };
        if (newProfileId !== entry.profileId) {
          delete store.operatorDisabled[entry.profileId];
        }
      }

      // Carry forward usageStats.
      if (store.usageStats?.[entry.profileId]) {
        store.usageStats = { ...store.usageStats, [newProfileId]: structuredClone(store.usageStats[entry.profileId]) };
        if (newProfileId !== entry.profileId) {
          delete store.usageStats[entry.profileId];
        }
      }

      // Clean oldProfileId from legacy store.order / lastGood.
      if (store.order) {
        for (const [orderProvider, list] of Object.entries(store.order)) {
          if (!Array.isArray(list)) {
            continue;
          }
          const filtered = list.filter((id) => id !== entry.profileId);
          if (filtered.length !== list.length) {
            store.order[orderProvider] = filtered;
          }
        }
      }
      if (store.lastGood) {
        for (const [prov, id] of Object.entries(store.lastGood)) {
          if (id === entry.profileId) {
            delete store.lastGood[prov];
          }
        }
      }

      result.migratedProfiles[entry.profileId] = newProfileId;
      result.migratedNewIds.push(newProfileId);
      if (!target.verified) {
        result.failedClosedIds.push(newProfileId);
      } else {
        verifiedAccountsForModelRefs.push({
          provider: target.provider,
          prefix: target.prefix,
          profileId: newProfileId,
          servedModels: target.servedModels,
          ...(target.wireModelIds ? { wireModelIds: target.wireModelIds } : {}),
        });
      }
      migratedForConnection += 1;
      result.changed = true;
    }

    if (deferredForConnection) {
      result.skippedOfflineConnections.push(connectionProfileId);
    }

    if (migratedForConnection > 0) {
      // Unpinned router pool off by default once individual accounts exist.
      placeConnectionUnpinnedOffByDefault(store, connectionProfileId, { force: true });
      const refs = buildUnambiguousMigratedModelRefs({
        connectionProvider: parent.provider,
        connectionProfileId,
        accounts: verifiedAccountsForModelRefs,
      });
      Object.assign(result.migratedModelRefs, refs);
    }
  }

  return result;
}

function rewriteHarnessPoolForMigration(value: unknown, profileMap: ReadonlyMap<string, string>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || profileMap.size === 0) {
    return undefined;
  }
  const record = value as { accounts?: unknown; out?: unknown };
  const next: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  let changed = false;

  if (Array.isArray(record.out)) {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const rawId of record.out) {
      if (typeof rawId !== "string") {
        // Kept, so a damaged list still reads as damaged (`harnessPoolRecordOfValue`).
        out.push(rawId);
        continue;
      }
      const mapped = profileMap.get(rawId) ?? rawId;
      if (mapped !== rawId) {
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
    const seenProfiles = new Set<string>();
    const accounts: unknown[] = [];
    let accountsChanged = false;
    for (const entry of record.accounts) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        accounts.push(entry);
        continue;
      }
      const rec = entry as Record<string, unknown>;
      const rawId = typeof rec.profileId === "string" ? rec.profileId : "";
      const mapped = rawId ? (profileMap.get(rawId) ?? rawId) : rawId;
      if (mapped && seenProfiles.has(mapped)) {
        accountsChanged = true;
        continue;
      }
      if (mapped) {
        seenProfiles.add(mapped);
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

function buildRoutingRewriteForMigration(
  profileMap: ReadonlyMap<string, string>,
  plan: MigratedModelRefPlan,
): RoutingReferenceRewrite {
  return buildSavedChoicesRoutingRewrite({
    profileMap,
    plan,
    rewriteHarnessPool: (value) => rewriteHarnessPoolForMigration(value, profileMap),
  });
}

function mapLegacyOrderForPoolSeed(
  preMigrationOrder: Readonly<Record<string, readonly string[]>> | undefined,
  migratedProfiles: Readonly<Record<string, string>>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [provider, list] of Object.entries(preMigrationOrder ?? {})) {
    if (!Array.isArray(list)) {
      continue;
    }
    const seen = new Set<string>();
    const mapped: string[] = [];
    for (const id of list) {
      const next = migratedProfiles[id] ?? id;
      if (next && !seen.has(next)) {
        seen.add(next);
        mapped.push(next);
      }
    }
    out[provider] = mapped;
  }
  return out;
}

async function resolveLiveSnapshotsForConnection(params: {
  connectionProfileId: string;
  connectionProvider: string;
  entries: readonly LegacyRouterDerivedEntry[];
  store: AuthProfileStore;
  getProvider?: (id: string) => ProviderRecord | undefined;
  getAdapter?: (id: string) => VirtualAccountAdapter | undefined;
  resolveManagementKey?: (
    provider: string,
  ) => Promise<{ ok: true; secret: string; routerRoot: string } | { ok: false }>;
  fetchFn?: typeof fetch;
  now: () => number;
}): Promise<{ snapshots?: VirtualAccountSnapshot[]; source?: SnapshotEvidenceSource; adapterId: string }> {
  const providerId = params.connectionProvider;
  const cachedRaw = getAdapterSnapshots(providerId);
  const record = (params.getProvider ?? getProvider)(providerId);
  const adapter =
    (params.getAdapter ?? getVirtualAccountAdapter)(record?.type ?? providerId) ??
    (params.getAdapter ?? getVirtualAccountAdapter)(providerId);
  const adapterId = adapter?.id ?? providerId;

  const knownPrefixesByRef: Record<string, string> = {};
  for (const entry of params.entries) {
    if (entry.ref) {
      knownPrefixesByRef[entry.ref] = entry.prefix;
    }
  }

  const cachedSnapshots = cachedRaw ? [...cachedRaw] : undefined;
  const cachedCoversAll = Boolean(
    cachedSnapshots &&
    cachedSnapshots.length > 0 &&
    params.entries.every((entry) => resolveMigrationTarget(entry, cachedSnapshots, adapterId).verified),
  );
  if (cachedSnapshots && cachedCoversAll) {
    return {
      snapshots: cachedSnapshots,
      source: "cache",
      adapterId,
    };
  }

  const fallbackCached = () =>
    cachedSnapshots && cachedSnapshots.length > 0
      ? { snapshots: cachedSnapshots, source: "cache" as const, adapterId }
      : { adapterId };

  if (!adapter || !record || !record.enabled) {
    return fallbackCached();
  }
  const meta = readRouterPanelMeta(record.meta);
  const routerRoot = normalizeRouterUpstreamRootUrl(record.baseUrl);
  if (!meta?.managementKeyVaultItemId || !routerRoot) {
    return fallbackCached();
  }
  const key = await (
    params.resolveManagementKey ??
    ((p: string) => resolveRouterManagementUsageKey(p, { purpose: "migrate virtual accounts" }))
  )(providerId).catch(() => ({ ok: false as const }));
  if (!key.ok || !key.secret.trim()) {
    return fallbackCached();
  }
  const resolvedRoot = normalizeRouterUpstreamRootUrl(key.routerRoot);
  if (!resolvedRoot || resolvedRoot !== routerRoot) {
    log.warn(`evt=virtual_account_migration_root_mismatch connection=${params.connectionProfileId}`);
    return fallbackCached();
  }

  const guard = guardRouterManagementFetch({
    provider: providerId,
    managementKey: key.secret,
    fetchFn: params.fetchFn ?? fetch,
    now: params.now,
  });
  if (guard.heldUntil() !== undefined) {
    return fallbackCached();
  }

  const conn: AdapterConnectionContext = {
    connectionProfileId: params.connectionProfileId,
    providerId,
    baseUrl: record.baseUrl ?? `${key.routerRoot}/v1`,
    managementRoot: key.routerRoot,
    managementToken: key.secret, // secret-scan-ok: runtime value from Vault
    managementFetch: guard.fetchFn,
    managementHeldUntil: guard.heldUntil,
    timeoutMs: LIVE_MIGRATION_READ_TIMEOUT_MS,
    now: params.now,
    operatorScoped: true,
    knownPrefixesByRef,
  };
  try {
    const snapshots = await adapter.listAccounts(conn);
    return { snapshots, source: "live", adapterId };
  } catch (err) {
    const errCode = err instanceof Error ? err.name : "error";
    log.warn(`evt=virtual_account_migration_deferred_offline connection=${params.connectionProfileId} err=${errCode}`);
    return fallbackCached();
  }
}

export type MigrationRoutingStoreDeps = {
  isRoutingStoreReadable?: () => boolean;
  writeMigratedProfiles?: typeof writeMigratedProfiles;
  writeMigratedModelRefs?: typeof writeMigratedModelRefs;
  retargetRoutingReferences?: typeof retargetRoutingReferences;
  rewritePoolStrategies?: typeof rewriteStrategyModelsInAccountPools;
  rewriteConfig?: (plan: MigratedModelRefPlan, profileMap: ReadonlyMap<string, string>) => Promise<boolean>;
  rewriteHarnessAgents?: (plan: MigratedModelRefPlan, profileMap: ReadonlyMap<string, string>) => Promise<boolean>;
  seedOrUpdatePools?: (params: {
    store: AuthProfileStore;
    preMigrationOrder: Record<string, string[]> | undefined;
    migratedProfiles: Readonly<Record<string, string>>;
    migratedModelRefs: Readonly<Record<string, string>>;
    migratedNewIds: readonly string[];
    now: number;
  }) => boolean;
  writeMarker?: typeof writeVirtualAccountMigrationMarker;
  readSavedChoicesMarker?: typeof readVirtualAccountSavedChoicesMarker;
  writeSavedChoicesMarker?: typeof writeVirtualAccountSavedChoicesMarker;
};

export type MigrateVirtualAccountsOptions = {
  agentDir?: string;
  /** Pre-fetched snapshots keyed by connectionProfileId (e.g. from first successful sync or tests). */
  snapshotsByConnection?: Readonly<Record<string, readonly VirtualAccountSnapshot[] | undefined>>;
  /** Authority of snapshots per connection (`"live"` authoritative vs `"cache"` non-authoritative). */
  snapshotSourceByConnection?: Readonly<Record<string, SnapshotEvidenceSource | undefined>>;
  adapterIdByConnection?: Readonly<Record<string, string>>;
  /** Disable live management reads (for deterministic offline-boot tests). */
  skipLiveRead?: boolean;
  getProvider?: (id: string) => ProviderRecord | undefined;
  getAdapter?: (id: string) => VirtualAccountAdapter | undefined;
  resolveManagementKey?: (
    provider: string,
  ) => Promise<{ ok: true; secret: string; routerRoot: string } | { ok: false }>;
  /** Test seam for injecting routing.db write/restart failures. */
  routingDeps?: MigrationRoutingStoreDeps;
  fetchFn?: typeof fetch;
  now?: () => number;
};

export type VirtualAccountMigrationResult = {
  status:
    | "already_migrated"
    | "noop_no_legacy"
    | "migrated"
    | "partial_offline"
    | "deferred_offline"
    | "store_unavailable";
  migratedCount: number;
  migratedProfiles: Record<string, string>;
  migratedModelRefs: Record<string, string>;
  failedClosedIds: string[];
  deferredProfileIds: string[];
  pendingOfflineConnections: string[];
};

let migrationInFlight: Promise<VirtualAccountMigrationResult> | null = null;

/**
 * Run the atomic, idempotent, offline-safe virtual-account migration (`virtualAccountMigrationV1`).
 * Safe to invoke both at gateway startup and on first successful adapter sync after an offline boot.
 * Never scans per-agent `sessions.db` files.
 */
export function migrateVirtualAccountsIfNeeded(
  opts: MigrateVirtualAccountsOptions = {},
): Promise<VirtualAccountMigrationResult> {
  if (migrationInFlight) {
    return migrationInFlight;
  }
  const run = runMigrationOnce(opts);
  migrationInFlight = run;
  void run.finally(() => {
    if (migrationInFlight === run) {
      migrationInFlight = null;
    }
  });
  return run;
}

async function runMigrationOnce(opts: MigrateVirtualAccountsOptions): Promise<VirtualAccountMigrationResult> {
  const nowFn = opts.now ?? Date.now;
  const now = nowFn();
  const routingReadableFn = opts.routingDeps?.isRoutingStoreReadable ?? isRoutingStoreReadable;
  const writeProfilesFn = opts.routingDeps?.writeMigratedProfiles ?? writeMigratedProfiles;
  const writeModelRefsFn = opts.routingDeps?.writeMigratedModelRefs ?? writeMigratedModelRefs;
  const retargetFn = opts.routingDeps?.retargetRoutingReferences ?? retargetRoutingReferences;
  const rewritePoolStrategiesFn = opts.routingDeps?.rewritePoolStrategies ?? rewriteStrategyModelsInAccountPools;
  const rewriteConfigFn = opts.routingDeps?.rewriteConfig ?? applySavedChoicesConfigRewrite;
  const rewriteHarnessAgentsFn = opts.routingDeps?.rewriteHarnessAgents ?? rewriteHarnessAgentsSavedChoices;
  const seedPoolsFn = opts.routingDeps?.seedOrUpdatePools ?? seedOrUpdateRoutingStoreAfterMigration;
  const writeMarkerFn = opts.routingDeps?.writeMarker ?? writeVirtualAccountMigrationMarker;
  const writeSavedChoicesMarkerFn = opts.routingDeps?.writeSavedChoicesMarker ?? writeVirtualAccountSavedChoicesMarker;

  const buildPlan = (
    store: AuthProfileStore,
    existingModelRefs: ReadonlyMap<string, string>,
    tightenBareV1Refs?: boolean,
    only?: readonly string[],
  ): MigratedModelRefPlan => {
    // These routers alone, their own redirects included: `only`, else all but those whose plain connection serves.
    const synced = Object.values(store.profiles).flatMap((cred) =>
      isVirtualAccountCredential(cred) ? [cred.via.connectionProfileId] : [],
    );
    const routers = only ?? [...new Set(synced)].filter((id) => !plainConnectionServes(store, id));
    const providers = new Set(routers.map((id) => normalizeProviderIdForAuth(store.profiles[id]?.provider ?? "")));
    const plan = buildMigratedModelRefPlan({
      store,
      ...pooledAccounts(),
      connectionProfileIds: routers,
      existingModelRefs: modelRefsOfProviders(existingModelRefs, (provider) => providers.has(provider)),
      ...(tightenBareV1Refs ? { tightenBareV1Refs: true } : {}),
    });
    // A choice pinned to one account is not on the plain connection: it finds its model whichever routers move here.
    return only
      ? plan
      : { ...plan, accountChainRefsLower: buildMigratedModelRefPlan({ store, existingModelRefs }).chainRefsLower };
  };

  const applySavedChoicesEverywhere = async (params: {
    store: AuthProfileStore;
    profileRedirects: ReadonlyMap<string, string>;
    existingModelRedirects: ReadonlyMap<string, string>;
    tightenBareV1Refs?: boolean;
    /** Move only these routers' choices: the ones whose rewrite is still owed. */
    only?: readonly string[];
  }): Promise<{ ok: boolean; plan: MigratedModelRefPlan }> => {
    const plan = buildPlan(params.store, params.existingModelRedirects, params.tightenBareV1Refs, params.only);
    const profileRedirects = params.only
      ? profileRefsOfRouters(params.profileRedirects, params.store, params.only)
      : params.profileRedirects;
    const hasRewrites =
      profileRedirects.size > 0 || plan.chainRefsLower.size > 0 || plan.v1BareTightenChainRefsLower.size > 0;
    const rewrite = buildRoutingRewriteForMigration(profileRedirects, plan);
    const pending = listPendingSavedChoicesRepairConnections(params.store);
    if (hasRewrites && pending.length > 0) {
      try {
        // Before anything moves, the chats' redirects below included: without its list, no choice is rewritten.
        await saveRouterSwitchOffChanges({
          connectionProfileIds: pending,
          store: params.store,
          plan,
          profileMap: profileRedirects,
          routing: rewrite,
          stillPending: (id) => isSavedChoicesRepairPendingNow(id, opts.agentDir),
          now,
        });
      } catch (err) {
        log.warn(`evt=virtual_account_saved_choices_list_unsaved err=${String(err)}`);
        return { ok: false, plan };
      }
    }
    const newSingleRefs: Record<string, string> = {};
    for (const [oldRef, newRef] of Object.entries(plan.singleRefs)) {
      if (params.existingModelRedirects.get(oldRef) !== newRef) {
        newSingleRefs[oldRef] = newRef;
      }
    }
    if (Object.keys(newSingleRefs).length > 0) {
      try {
        writeModelRefsFn(newSingleRefs, now);
      } catch (err) {
        log.warn(`evt=virtual_account_saved_choices_refs_write_failed err=${String(err)}`);
        return { ok: false, plan };
      }
    }
    let routingOk = true;
    if (hasRewrites) {
      try {
        const scan = await retargetFn(rewrite, { apply: true });
        routingOk = scan !== null && !scan.rolledBack;
      } catch (err) {
        routingOk = false;
        log.warn(`evt=virtual_account_migration_routing_rewrite_error err=${String(err)}`);
      }
    }
    let poolStrategiesOk = true;
    if (hasRewrites) {
      try {
        rewritePoolStrategiesFn((models) => rewriteMigratedModelChain(models, plan, profileRedirects), now);
      } catch (err) {
        poolStrategiesOk = false;
        log.warn(`evt=virtual_account_saved_choices_pool_strategy_error err=${String(err)}`);
      }
    }
    const configOk = await rewriteConfigFn(plan, profileRedirects);
    const harnessOk = await rewriteHarnessAgentsFn(plan, profileRedirects);
    return { ok: routingOk && poolStrategiesOk && configOk && harnessOk, plan };
  };

  const readStore = (): AuthProfileStore =>
    opts.agentDir
      ? loadAuthProfileStoreForAgent(opts.agentDir, { allowKeychainPrompt: false })
      : ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  await finishRoutersTurnedBackOn(readStore(), opts.agentDir);
  const initialStore = readStore();

  const marker = readVirtualAccountMigrationMarker();
  const savedChoicesMarker = readVirtualAccountSavedChoicesMarker();
  const legacyEntries = listLegacyRouterDerivedProfiles(initialStore);
  // A router with no account to move its choices to (none in a pool yet) keeps its mark and waits: it is neither
  // cleared here nor a reason to replay on every boot. The first sync after an account joins a pool finishes it.
  const pendingWithAccounts = (store: AuthProfileStore, plan: MigratedModelRefPlan): string[] =>
    listPendingSavedChoicesRepairConnections(store).filter((id) => planHasAccountsOf(plan, id));
  const pendingRepairConnections =
    listPendingSavedChoicesRepairConnections(initialStore).length > 0
      ? pendingWithAccounts(initialStore, buildPlan(initialStore, new Map()))
      : [];
  const savedChoicesUpToDate =
    savedChoicesMarker !== undefined &&
    savedChoicesMarker.version >= VIRTUAL_ACCOUNT_SAVED_CHOICES_CURRENT_VERSION &&
    pendingRepairConnections.length === 0;

  if (marker && savedChoicesUpToDate && legacyEntries.length === 0) {
    return {
      status: "already_migrated",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      deferredProfileIds: [],
      pendingOfflineConnections: [],
    };
  }

  // Already-migrated install (roll 69 / v1 bare saved-choices replay / interrupted first-sync
  // repair): replay saved-choice rewrites idempotently, clear any pending first-sync repair flags,
  // and stamp `virtualAccountSavedChoicesV1` at version 2.
  if (marker && !savedChoicesUpToDate && legacyEntries.length === 0) {
    if (!routingReadableFn()) {
      return {
        status: "store_unavailable",
        migratedCount: 0,
        migratedProfiles: {},
        migratedModelRefs: {},
        failedClosedIds: [],
        deferredProfileIds: [],
        pendingOfflineConnections: [],
      };
    }
    const existingProfileRedirects = readMigratedProfiles();
    const existingModelRedirects = readMigratedModelRefs();
    const { ok, plan } = await applySavedChoicesEverywhere({
      store: initialStore,
      profileRedirects: existingProfileRedirects,
      existingModelRedirects,
      tightenBareV1Refs: savedChoicesMarker?.version === 1,
      // The replay ran for every router already: only the ones still owed theirs brought this one on.
      ...(savedChoicesMarker?.version === VIRTUAL_ACCOUNT_SAVED_CHOICES_CURRENT_VERSION
        ? { only: pendingRepairConnections }
        : {}),
    });
    if (!ok) {
      return {
        status: "store_unavailable",
        migratedCount: 0,
        migratedProfiles: {},
        migratedModelRefs: {},
        failedClosedIds: [],
        deferredProfileIds: [],
        pendingOfflineConnections: [],
      };
    }
    const finishedConnections = pendingWithAccounts(initialStore, plan);
    if (finishedConnections.length > 0) {
      const cleared = await clearPendingSavedChoicesRepair({
        ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
        connectionProfileIds: finishedConnections,
      });
      if (!cleared) {
        return {
          status: "store_unavailable",
          migratedCount: 0,
          migratedProfiles: {},
          migratedModelRefs: {},
          failedClosedIds: [],
          deferredProfileIds: [],
          pendingOfflineConnections: [],
        };
      }
    }
    try {
      writeSavedChoicesMarkerFn({
        version: VIRTUAL_ACCOUNT_SAVED_CHOICES_CURRENT_VERSION,
        completedAt: now,
        modelRefCount: Object.keys(plan.singleRefs).length,
      });
    } catch (err) {
      log.warn(`evt=virtual_account_saved_choices_marker_write_failed err=${String(err)}`);
      return {
        status: "store_unavailable",
        migratedCount: 0,
        migratedProfiles: {},
        migratedModelRefs: {},
        failedClosedIds: [],
        deferredProfileIds: [],
        pendingOfflineConnections: [],
      };
    }
    log.info(`evt=virtual_account_saved_choices_replay_done modelRefs=${Object.keys(plan.singleRefs).length}`);
    return {
      status: "already_migrated",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: plan.singleRefs,
      failedClosedIds: [],
      deferredProfileIds: [],
      pendingOfflineConnections: [],
    };
  }

  // No legacy profiles to migrate: ensure Default Pool is seeded (plus replay any interrupted routing rewrite)
  // and stamp markers ONLY when every store write actually succeeded.
  if (legacyEntries.length === 0) {
    if (!routingReadableFn()) {
      return {
        status: "store_unavailable",
        migratedCount: 0,
        migratedProfiles: {},
        migratedModelRefs: {},
        failedClosedIds: [],
        deferredProfileIds: [],
        pendingOfflineConnections: [],
      };
    }
    const existingProfileRedirects = readMigratedProfiles();
    const existingModelRedirects = readMigratedModelRefs();
    const poolOk = seedPoolsFn({
      store: initialStore,
      preMigrationOrder: initialStore.order,
      migratedProfiles: Object.fromEntries(existingProfileRedirects),
      migratedModelRefs: Object.fromEntries(existingModelRedirects),
      migratedNewIds: [...existingProfileRedirects.values()],
      now,
    });
    const savedChoices = poolOk
      ? await applySavedChoicesEverywhere({
          store: initialStore,
          profileRedirects: existingProfileRedirects,
          existingModelRedirects,
          tightenBareV1Refs: savedChoicesMarker?.version === 1,
        })
      : {
          ok: false,
          plan: buildMigratedModelRefPlan({ store: initialStore, existingModelRefs: existingModelRedirects }),
        };
    if (!poolOk || !savedChoices.ok) {
      return {
        status: "store_unavailable",
        migratedCount: 0,
        migratedProfiles: {},
        migratedModelRefs: {},
        failedClosedIds: [],
        deferredProfileIds: [],
        pendingOfflineConnections: [],
      };
    }
    const finishedConnections = pendingWithAccounts(initialStore, savedChoices.plan);
    if (finishedConnections.length > 0) {
      const cleared = await clearPendingSavedChoicesRepair({
        ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
        connectionProfileIds: finishedConnections,
      });
      if (!cleared) {
        return {
          status: "store_unavailable",
          migratedCount: 0,
          migratedProfiles: {},
          migratedModelRefs: {},
          failedClosedIds: [],
          deferredProfileIds: [],
          pendingOfflineConnections: [],
        };
      }
    }
    try {
      writeMarkerFn({ version: 1, completedAt: now, migratedCount: existingProfileRedirects.size });
      writeSavedChoicesMarkerFn({
        version: VIRTUAL_ACCOUNT_SAVED_CHOICES_CURRENT_VERSION,
        completedAt: now,
        modelRefCount: Object.keys(savedChoices.plan.singleRefs).length,
      });
    } catch (err) {
      log.warn(`evt=virtual_account_migration_marker_write_failed err=${String(err)}`);
      return {
        status: "store_unavailable",
        migratedCount: 0,
        migratedProfiles: {},
        migratedModelRefs: {},
        failedClosedIds: [],
        deferredProfileIds: [],
        pendingOfflineConnections: [],
      };
    }
    return {
      status: "noop_no_legacy",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: savedChoices.plan.singleRefs,
      failedClosedIds: [],
      deferredProfileIds: [],
      pendingOfflineConnections: [],
    };
  }

  // Resolve verified snapshots per connection (never touches store if router is offline).
  const snapshotsByConnection: Record<string, readonly VirtualAccountSnapshot[] | undefined> = {
    ...opts.snapshotsByConnection,
  };
  const snapshotSourceByConnection: Record<string, SnapshotEvidenceSource | undefined> = {
    ...opts.snapshotSourceByConnection,
  };
  const adapterIdByConnection: Record<string, string> = {
    ...opts.adapterIdByConnection,
  };
  const entriesByConnection = new Map<string, { provider: string; entries: LegacyRouterDerivedEntry[] }>();
  for (const entry of legacyEntries) {
    const existing = entriesByConnection.get(entry.connectionProfileId);
    if (existing) {
      existing.entries.push(entry);
    } else {
      entriesByConnection.set(entry.connectionProfileId, {
        provider: entry.connectionProvider,
        entries: [entry],
      });
    }
  }
  for (const [connectionProfileId, { provider: connectionProvider, entries }] of entriesByConnection) {
    if (snapshotsByConnection[connectionProfileId] !== undefined) {
      adapterIdByConnection[connectionProfileId] ??= connectionProvider;
      snapshotSourceByConnection[connectionProfileId] ??= "live";
      continue;
    }
    if (opts.skipLiveRead) {
      const cached = getAdapterSnapshots(connectionProvider);
      if (cached && cached.length > 0) {
        snapshotsByConnection[connectionProfileId] = [...cached];
        snapshotSourceByConnection[connectionProfileId] = "cache";
      }
      adapterIdByConnection[connectionProfileId] ??= connectionProvider;
      continue;
    }
    const resolved = await resolveLiveSnapshotsForConnection({
      connectionProfileId,
      connectionProvider,
      entries,
      store: initialStore,
      getProvider: opts.getProvider,
      getAdapter: opts.getAdapter,
      resolveManagementKey: opts.resolveManagementKey,
      fetchFn: opts.fetchFn,
      now: nowFn,
    });
    snapshotsByConnection[connectionProfileId] = resolved.snapshots;
    if (resolved.source) {
      snapshotSourceByConnection[connectionProfileId] = resolved.source;
    }
    adapterIdByConnection[connectionProfileId] = resolved.adapterId;
  }

  // Pre-compute redirect tables on a dry-run clone so we can persist `migrated_profiles` and
  // `migrated_model_refs` to routing.db BEFORE replacing auth-profiles.json (crash-safe order).
  const previewStore = structuredClone(initialStore);
  const preview = applyVirtualAccountMigrationToStore(previewStore, {
    snapshotsByConnection,
    snapshotSourceByConnection,
    adapterIdByConnection,
    now,
  });

  if (!preview.changed) {
    return {
      status: preview.skippedOfflineConnections.length > 0 ? "deferred_offline" : "noop_no_legacy",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      deferredProfileIds: preview.deferredProfileIds,
      pendingOfflineConnections: preview.skippedOfflineConnections,
    };
  }

  // Step 1 (mandatory durability gate): routing.db MUST durably persist matching redirect tables
  // BEFORE deleting/renaming any legacy rows in auth-profiles.json. Never swallow failures.
  if (!routingReadableFn()) {
    log.warn("evt=virtual_account_migration_aborted reason=routing_store_unavailable");
    return {
      status: "store_unavailable",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      deferredProfileIds: preview.deferredProfileIds,
      pendingOfflineConnections: preview.skippedOfflineConnections,
    };
  }

  const persistedProfiles = new Map<string, string>();
  const persistedModelRefs = new Map<string, string>();
  const persistRedirectsOrThrow = (
    profiles: Readonly<Record<string, string>>,
    modelRefs: Readonly<Record<string, string>>,
  ): void => {
    const missingProfiles: Record<string, string> = {};
    for (const [oldId, newId] of Object.entries(profiles)) {
      if (persistedProfiles.get(oldId) !== newId) {
        missingProfiles[oldId] = newId;
      }
    }
    const missingModelRefs: Record<string, string> = {};
    for (const [oldRef, newRef] of Object.entries(modelRefs)) {
      if (persistedModelRefs.get(oldRef) !== newRef) {
        missingModelRefs[oldRef] = newRef;
      }
    }
    if (Object.keys(missingProfiles).length > 0) {
      writeProfilesFn(missingProfiles, now);
      for (const [oldId, newId] of Object.entries(missingProfiles)) {
        persistedProfiles.set(oldId, newId);
      }
    }
    if (Object.keys(missingModelRefs).length > 0) {
      writeModelRefsFn(missingModelRefs, now);
      for (const [oldRef, newRef] of Object.entries(missingModelRefs)) {
        persistedModelRefs.set(oldRef, newRef);
      }
    }
  };

  try {
    persistRedirectsOrThrow(preview.migratedProfiles, preview.migratedModelRefs);
  } catch (err) {
    log.warn(`evt=virtual_account_migration_redirects_write_failed err=${String(err)}`);
    return {
      status: "store_unavailable",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      deferredProfileIds: preview.deferredProfileIds,
      pendingOfflineConnections: preview.skippedOfflineConnections,
    };
  }

  // Step 2 (atomic lock): rewrite auth-profiles.json ONLY after confirming matching redirects
  // for the live store's exact migrated entries are durably in routing.db.
  let applied: StoreMigrationResult | undefined;
  let finalStoreSnapshot: AuthProfileStore | undefined;
  let redirectSyncFailed = false;
  const saved = await updateAuthProfileStoreWithLock({
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    updater: (liveStore) => {
      const candidate = structuredClone(liveStore);
      const outcome = applyVirtualAccountMigrationToStore(candidate, {
        snapshotsByConnection,
        snapshotSourceByConnection,
        adapterIdByConnection,
        now,
      });
      if (!outcome.changed) {
        applied = outcome;
        return false;
      }
      try {
        persistRedirectsOrThrow(outcome.migratedProfiles, outcome.migratedModelRefs);
      } catch (err) {
        redirectSyncFailed = true;
        log.warn(`evt=virtual_account_migration_redirects_sync_failed err=${String(err)}`);
        return false;
      }
      const liveOutcome = applyVirtualAccountMigrationToStore(liveStore, {
        snapshotsByConnection,
        snapshotSourceByConnection,
        adapterIdByConnection,
        now,
      });
      applied = liveOutcome;
      if (liveOutcome.changed) {
        finalStoreSnapshot = structuredClone(liveStore);
      }
      return liveOutcome.changed;
    },
  });

  if (redirectSyncFailed || !saved || !applied) {
    return {
      status: "store_unavailable",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      deferredProfileIds: preview.deferredProfileIds,
      pendingOfflineConnections: preview.skippedOfflineConnections,
    };
  }

  // Step 3: seed/rewrite Default Pool & rewrite harnessPool:* / routing_rules / routing_settings in routing.db.
  // Always replay across ALL durable redirects (`migrated_profiles` + `migrated_model_refs`) merged with the
  // current batch so an earlier batch whose routing rewrite failed (while another parent was deferred) is
  // replayed before stamping the global completion marker.
  let allProfileRedirects: Map<string, string>;
  let allModelRefRedirects: Map<string, string>;
  let readDurableOk = true;
  try {
    allProfileRedirects = new Map<string, string>(readMigratedProfiles());
    for (const [oldId, newId] of Object.entries(applied.migratedProfiles)) {
      allProfileRedirects.set(oldId, newId);
    }
    allModelRefRedirects = new Map<string, string>(readMigratedModelRefs());
    for (const [oldRef, newRef] of Object.entries(applied.migratedModelRefs)) {
      allModelRefRedirects.set(oldRef, newRef);
    }
  } catch (err) {
    readDurableOk = false;
    allProfileRedirects = new Map(Object.entries(applied.migratedProfiles));
    allModelRefRedirects = new Map(Object.entries(applied.migratedModelRefs));
    log.warn(`evt=virtual_account_migration_redirects_read_failed err=${String(err)}`);
  }

  const allProfileRedirectsObj = Object.fromEntries(allProfileRedirects);
  const allModelRefRedirectsObj = Object.fromEntries(allModelRefRedirects);
  const allMigratedNewIds = [...new Set([...allProfileRedirects.values(), ...applied.migratedNewIds])];

  const poolOk =
    readDurableOk &&
    seedPoolsFn({
      store: finalStoreSnapshot ?? initialStore,
      preMigrationOrder: applied.preMigrationOrder,
      migratedProfiles: allProfileRedirectsObj,
      migratedModelRefs: allModelRefRedirectsObj,
      migratedNewIds: allMigratedNewIds,
      now,
    });

  const savedChoices =
    readDurableOk && poolOk
      ? await applySavedChoicesEverywhere({
          store: finalStoreSnapshot ?? initialStore,
          profileRedirects: allProfileRedirects,
          existingModelRedirects: allModelRefRedirects,
        })
      : {
          ok: false,
          plan: buildMigratedModelRefPlan({
            store: finalStoreSnapshot ?? initialStore,
            existingModelRefs: allModelRefRedirects,
          }),
        };

  const migratedCount = Object.keys(applied.migratedProfiles).length;
  let clearPendingOk = true;
  if (readDurableOk && poolOk && savedChoices.ok) {
    const postPendingConnections = pendingWithAccounts(finalStoreSnapshot ?? initialStore, savedChoices.plan);
    if (postPendingConnections.length > 0) {
      clearPendingOk = await clearPendingSavedChoicesRepair({
        ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
        connectionProfileIds: postPendingConnections,
      });
    }
  }
  const routingWorkComplete = readDurableOk && poolOk && savedChoices.ok && clearPendingOk;
  const fullyMigrated =
    routingWorkComplete && applied.skippedOfflineConnections.length === 0 && applied.deferredProfileIds.length === 0;

  // Step 4: stamp idempotent markers ONLY when all accounts migrated AND all saved-choice updates succeeded.
  let markerOk = true;
  if (fullyMigrated) {
    try {
      writeMarkerFn({ version: 1, completedAt: now, migratedCount: allProfileRedirects.size });
      writeSavedChoicesMarkerFn({
        version: VIRTUAL_ACCOUNT_SAVED_CHOICES_CURRENT_VERSION,
        completedAt: now,
        modelRefCount: Object.keys(savedChoices.plan.singleRefs).length,
      });
    } catch (err) {
      markerOk = false;
      log.warn(`evt=virtual_account_migration_marker_write_failed err=${String(err)}`);
    }
  }

  const finalStatus: VirtualAccountMigrationResult["status"] =
    !routingWorkComplete || !markerOk
      ? "store_unavailable"
      : applied.skippedOfflineConnections.length > 0 || applied.deferredProfileIds.length > 0
        ? "partial_offline"
        : "migrated";

  const reportedModelRefs =
    Object.keys(savedChoices.plan.singleRefs).length > 0 ? savedChoices.plan.singleRefs : applied.migratedModelRefs;

  log.info(
    `evt=virtual_account_migration_done status=${finalStatus} migrated=${migratedCount} modelRefs=${Object.keys(reportedModelRefs).length} failedClosed=${applied.failedClosedIds.length} deferred=${applied.deferredProfileIds.length} offline=${applied.skippedOfflineConnections.length}`,
  );

  return {
    status: finalStatus,
    migratedCount,
    migratedProfiles: applied.migratedProfiles,
    migratedModelRefs: reportedModelRefs,
    failedClosedIds: applied.failedClosedIds,
    deferredProfileIds: applied.deferredProfileIds,
    pendingOfflineConnections: applied.skippedOfflineConnections,
  };
}

function seedOrUpdateRoutingStoreAfterMigration(params: {
  store: AuthProfileStore;
  preMigrationOrder: Record<string, string[]> | undefined;
  migratedProfiles: Readonly<Record<string, string>>;
  migratedModelRefs: Readonly<Record<string, string>>;
  migratedNewIds: readonly string[];
  now: number;
}): boolean {
  if (!isRoutingStoreReadable()) {
    return false;
  }
  try {
    const existingDefault = readDefaultAccountPool();
    const resolveProvider = (profileId: string): string | undefined => params.store.profiles?.[profileId]?.provider;
    if (!existingDefault) {
      const legacyProviderOrder = readRoutingTable().providerOrder ?? [];
      const mappedOrderByProvider = mapLegacyOrderForPoolSeed(params.preMigrationOrder, params.migratedProfiles);
      const allProfileIds = Object.keys(params.store.profiles ?? {});
      const seeded = seedDefaultAccountPoolFromLegacy({
        providerOrder: legacyProviderOrder,
        accountOrderByProvider: mappedOrderByProvider,
        allProfileIds,
        resolveProvider,
        now: params.now,
      });
      return seeded.pool !== undefined;
    }
    rewriteProfilesInAccountPools(params.migratedProfiles, {
      appendToDefault: params.migratedNewIds,
      now: params.now,
    });
    return true;
  } catch (err) {
    log.warn(`evt=virtual_account_migration_pool_update_failed err=${String(err)}`);
    return false;
  }
}

/** Test isolation only. */
export function resetVirtualAccountMigrationForTests(): void {
  migrationInFlight = null;
}
