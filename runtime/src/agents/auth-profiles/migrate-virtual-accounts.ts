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
import { ROUTING_KINDS } from "../../canon/routing-kinds.js";
import type { OwnerBillingSetting } from "../../canon/owner-billing.js";
import { normalizeRouterUpstreamRootUrl, readRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { guardRouterManagementFetch } from "../../gateway/router-panel/management-hold.js";
import { resolveRouterManagementUsageKey } from "../../gateway/router-panel/usage-key.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { getRouterManagementView, isRouterDerivedProfile } from "../providers/router-management-view.js";
import type { RouterManagementView } from "../providers/router-provider.types.js";
import { getProvider, type ProviderRecord } from "../providers/store.js";
import {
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
  writeMigratedModelRefs,
  writeMigratedProfiles,
  writeVirtualAccountMigrationMarker,
} from "../routing/migration-redirects.js";
import {
  readDefaultAccountPool,
  rewriteProfilesInAccountPools,
  seedDefaultAccountPoolFromLegacy,
} from "../routing/pools-store.js";
import { readRoutingTable, retargetRoutingReferences, type RoutingReferenceRewrite } from "../routing/store.js";
import { resolveStoredProfileOwnerBilling } from "./owner-billing-read.js";
import { readAccountPlace, servedKindsOfStoredProfile, storedProfileCanBill } from "./routability.js";
import {
  ensureAuthProfileStore,
  loadAuthProfileStoreForAgent,
  updateAuthProfileStoreWithLock,
} from "./store.js";
import type {
  AccountKindPlaces,
  ApiKeyCredential,
  AuthProfileCredential,
  AuthProfileStore,
  VirtualAccountCredential,
} from "./types.js";
import { isVirtualAccountCredential, parseAccountKind } from "./virtual-account-fields.js";

const log = createSubsystemLogger("virtual-account-migration");

/** Non-operator credential metadata marking that unpinned router default-off has already been applied once. */
export const ROUTER_UNPINNED_DEFAULT_OFF_KEY = "routerUnpinnedDefaultOff";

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
  const livePrefixes = new Set(
    view.accounts.map((a) => a.prefix?.trim()).filter((p): p is string => Boolean(p)),
  );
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
    // path-comparison-allow: router account prefix (`a1/<model>`), not a filesystem path
    const plainModels = prefix
      ? account.models.map((m) => m.id).filter((id) => !id.startsWith(`${prefix}/`))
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
    if (!isRouterDerivedProfile(profiles as Record<string, unknown>, profileId)) {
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
        places: nextPlaces,
      },
    };
  }
  if (connection.metadata?.[ROUTER_UNPINNED_DEFAULT_OFF_KEY] !== "1") {
    store.profiles[connectionProfileId] = {
      ...connection,
      metadata: {
        ...connection.metadata,
        [ROUTER_UNPINNED_DEFAULT_OFF_KEY]: "1",
      },
    };
    changed = true;
  }
  return changed;
}

/**
 * Build the unambiguous `<connectionProvider>/<model>` -> `<upstreamProvider>/<canonicalModel>`
 * redirect map from verified migrated accounts. Models served by more than one upstream provider
 * are omitted so migration never silently moves an ambiguous ref onto the wrong service.
 */
export function buildUnambiguousMigratedModelRefs(params: {
  connectionProvider: string;
  accounts: ReadonlyArray<{
    provider: string;
    prefix: string;
    servedModels: readonly string[];
    wireModelIds?: Readonly<Record<string, string>>;
  }>;
}): Record<string, string> {
  const connProvider = normalizeProviderIdForAuth(params.connectionProvider);
  if (!connProvider) {
    return {};
  }
  const candidatesByOld = new Map<string, { displayOld: string; targets: Set<string> }>();
  const addCandidate = (oldRef: string, newRef: string) => {
    if (!oldRef || !newRef || oldRef.toLowerCase() === newRef.toLowerCase()) {
      return;
    }
    const key = oldRef.toLowerCase();
    let bucket = candidatesByOld.get(key);
    if (!bucket) {
      bucket = { displayOld: oldRef, targets: new Set<string>() };
      candidatesByOld.set(key, bucket);
    }
    bucket.targets.add(newRef);
  };

  for (const account of params.accounts) {
    const upstream = normalizeProviderIdForAuth(account.provider);
    if (!upstream || upstream === connProvider) {
      continue;
    }
    const prefix = account.prefix.trim();
    for (const canonicalModel of account.servedModels) {
      const canonical = canonicalModel.trim();
      if (!canonical) {
        continue;
      }
      const target = `${upstream}/${canonical}`;
      addCandidate(`${connProvider}/${canonical}`, target);
      if (prefix) {
        addCandidate(`${connProvider}/${prefix}/${canonical}`, target);
      }
      const wire = account.wireModelIds?.[canonical]?.trim();
      if (wire && wire !== canonical) {
        addCandidate(`${connProvider}/${wire}`, target);
        if (prefix) {
          addCandidate(`${connProvider}/${prefix}/${wire}`, target);
        }
      }
    }
  }

  const out: Record<string, string> = {};
  for (const { displayOld, targets } of candidatesByOld.values()) {
    if (targets.size === 1) {
      const [only] = [...targets];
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

function matchLegacyEntryToSnapshot(
  entry: LegacyRouterDerivedEntry,
  snapshots: readonly VirtualAccountSnapshot[],
): VirtualAccountSnapshot | undefined {
  if (entry.ref) {
    const byRef = snapshots.find((s) => s.ref === entry.ref);
    if (byRef) {
      return byRef;
    }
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
    const verified = Boolean(parsedKind && normalizedProvider);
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
        inheritedPayPerUseModels[modelKey] = structuredClone(entry);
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
  skippedOfflineConnections: string[];
  preMigrationOrder?: Record<string, string[]>;
};

/**
 * Pure atomic in-memory store transform for migrating legacy `cliproxy:aN` profiles
 * in `auth-profiles.json` to `<upstreamProvider>:via:<adapter>:<prefix>`.
 *
 * Connections absent from `snapshotsByConnection` are treated as offline and left
 * 100% untouched.
 */
export function applyVirtualAccountMigrationToStore(
  store: AuthProfileStore,
  params: {
    snapshotsByConnection: Readonly<Record<string, readonly VirtualAccountSnapshot[] | undefined>>;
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

    for (const entry of entries) {
      const target = resolveMigrationTarget(entry, snapshots, adapterId);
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
      const chatLackedConsent =
        pre.preCanBill && store.accountYesSince !== undefined && !pre.preAccountYes?.chat;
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
        const kindLackedConsent =
          pre.preCanBill && store.accountYesSince !== undefined && !pre.preAccountYes?.[kind];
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

      // Carry forward agentUse.
      if (store.agentUse?.[entry.profileId]) {
        store.agentUse = { ...store.agentUse, [newProfileId]: structuredClone(store.agentUse[entry.profileId]) };
        if (newProfileId !== entry.profileId) {
          delete store.agentUse[entry.profileId];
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
          servedModels: target.servedModels,
          ...(target.wireModelIds ? { wireModelIds: target.wireModelIds } : {}),
        });
      }
      migratedForConnection += 1;
      result.changed = true;
    }

    if (migratedForConnection > 0) {
      // Unpinned router pool off by default once individual accounts exist.
      placeConnectionUnpinnedOffByDefault(store, connectionProfileId, { force: true });
      const refs = buildUnambiguousMigratedModelRefs({
        connectionProvider: parent.provider,
        accounts: verifiedAccountsForModelRefs,
      });
      Object.assign(result.migratedModelRefs, refs);
    }
  }

  return result;
}

function rewriteHarnessPoolForMigration(
  value: unknown,
  profileMap: ReadonlyMap<string, string>,
): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || profileMap.size === 0) {
    return undefined;
  }
  const record = value as { accounts?: unknown; out?: unknown };
  const next: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  let changed = false;

  if (Array.isArray(record.out)) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const rawId of record.out) {
      if (typeof rawId !== "string") {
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
  modelRefMap: ReadonlyMap<string, string>,
): RoutingReferenceRewrite {
  const modelRefLower = new Map<string, string>();
  for (const [oldRef, newRef] of modelRefMap) {
    modelRefLower.set(oldRef.trim().toLowerCase(), newRef);
  }
  const mapModelRef = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    return modelRefMap.get(trimmed) ?? modelRefLower.get(trimmed.toLowerCase());
  };

  return {
    chain: (models) => {
      if (modelRefMap.size === 0) {
        return undefined;
      }
      let changed = false;
      const seen = new Set<string>();
      const out: string[] = [];
      for (const entry of models) {
        const mapped = mapModelRef(entry) ?? entry;
        if (mapped !== entry) {
          changed = true;
        }
        if (!seen.has(mapped)) {
          seen.add(mapped);
          out.push(mapped);
        } else {
          changed = true;
        }
      }
      return changed ? out : undefined;
    },
    providerOrder: () => undefined,
    harnessPool: (value) => rewriteHarnessPoolForMigration(value, profileMap),
    rowKey: (key) => mapModelRef(key),
    kindSeed: (value) => (typeof value === "string" ? mapModelRef(value) : undefined),
  };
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
  store: AuthProfileStore;
  getProvider?: (id: string) => ProviderRecord | undefined;
  getAdapter?: (id: string) => VirtualAccountAdapter | undefined;
  resolveManagementKey?: (provider: string) => Promise<{ ok: true; secret: string; routerRoot: string } | { ok: false }>;
  fetchFn?: typeof fetch;
  now: () => number;
}): Promise<{ snapshots?: VirtualAccountSnapshot[]; adapterId: string }> {
  const providerId = params.connectionProvider;
  const cachedView = getRouterManagementView(providerId);
  const record = (params.getProvider ?? getProvider)(providerId);
  const adapter =
    (params.getAdapter ?? getVirtualAccountAdapter)(record?.type ?? providerId) ??
    (params.getAdapter ?? getVirtualAccountAdapter)(providerId);
  const adapterId = adapter?.id ?? providerId;

  const knownPrefixesByRef: Record<string, string> = {};
  for (const entry of listLegacyRouterDerivedProfiles(params.store)) {
    if (entry.connectionProfileId === params.connectionProfileId && entry.ref) {
      knownPrefixesByRef[entry.ref] = entry.prefix;
    }
  }

  if (cachedView) {
    return {
      snapshots: snapshotsFromRouterManagementView(cachedView, {
        knownPrefixesByRef,
        operatorScoped: true,
      }),
      adapterId,
    };
  }

  if (!adapter || !record || !record.enabled) {
    return { adapterId };
  }
  const meta = readRouterPanelMeta(record.meta);
  const routerRoot = normalizeRouterUpstreamRootUrl(record.baseUrl);
  if (!meta?.managementKeyVaultItemId || !routerRoot) {
    return { adapterId };
  }
  const key = await (
    params.resolveManagementKey ??
    ((p: string) => resolveRouterManagementUsageKey(p, { purpose: "migrate virtual accounts" }))
  )(providerId).catch(() => ({ ok: false as const }));
  if (!key.ok || !key.secret.trim()) {
    return { adapterId };
  }

  const guard = guardRouterManagementFetch({
    provider: providerId,
    managementKey: key.secret,
    fetchFn: params.fetchFn ?? fetch,
    now: params.now,
  });
  if (guard.heldUntil() !== undefined) {
    return { adapterId };
  }

  const conn: AdapterConnectionContext = {
    connectionProfileId: params.connectionProfileId,
    providerId,
    baseUrl: record.baseUrl ?? `${routerRoot}/v1`,
    managementRoot: routerRoot,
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
    return { snapshots, adapterId };
  } catch (err) {
    log.warn(
      `evt=virtual_account_migration_deferred_offline connection=${params.connectionProfileId} err=${err instanceof Error ? err.message : String(err)}`,
    );
    return { adapterId };
  }
}

export type MigrateVirtualAccountsOptions = {
  agentDir?: string;
  /** Pre-fetched snapshots keyed by connectionProfileId (e.g. from first successful sync or tests). */
  snapshotsByConnection?: Readonly<Record<string, readonly VirtualAccountSnapshot[] | undefined>>;
  adapterIdByConnection?: Readonly<Record<string, string>>;
  /** Disable live management reads (for deterministic offline-boot tests). */
  skipLiveRead?: boolean;
  getProvider?: (id: string) => ProviderRecord | undefined;
  getAdapter?: (id: string) => VirtualAccountAdapter | undefined;
  resolveManagementKey?: (provider: string) => Promise<{ ok: true; secret: string; routerRoot: string } | { ok: false }>;
  fetchFn?: typeof fetch;
  now?: () => number;
};

export type VirtualAccountMigrationResult = {
  status: "already_migrated" | "noop_no_legacy" | "migrated" | "partial_offline" | "deferred_offline" | "store_unavailable";
  migratedCount: number;
  migratedProfiles: Record<string, string>;
  migratedModelRefs: Record<string, string>;
  failedClosedIds: string[];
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

  const initialStore = opts.agentDir
    ? loadAuthProfileStoreForAgent(opts.agentDir, { allowKeychainPrompt: false })
    : ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });

  const marker = readVirtualAccountMigrationMarker();
  const legacyEntries = listLegacyRouterDerivedProfiles(initialStore);

  if (marker && legacyEntries.length === 0) {
    return {
      status: "already_migrated",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      pendingOfflineConnections: [],
    };
  }

  // No legacy profiles to migrate: ensure Default Pool is seeded (plus finish any interrupted routing rewrite) and stamp marker.
  if (legacyEntries.length === 0) {
    const existingProfileRedirects = readMigratedProfiles();
    const existingModelRedirects = readMigratedModelRefs();
    seedOrUpdateRoutingStoreAfterMigration({
      store: initialStore,
      preMigrationOrder: initialStore.order,
      migratedProfiles: Object.fromEntries(existingProfileRedirects),
      migratedModelRefs: Object.fromEntries(existingModelRedirects),
      migratedNewIds: [...existingProfileRedirects.values()],
      now,
    });
    if (existingProfileRedirects.size > 0 || existingModelRedirects.size > 0) {
      const rewrite = buildRoutingRewriteForMigration(existingProfileRedirects, existingModelRedirects);
      await retargetRoutingReferences(rewrite, { apply: true }).catch((err) => {
        log.warn(`evt=virtual_account_migration_routing_rewrite_error err=${String(err)}`);
      });
    }
    try {
      writeVirtualAccountMigrationMarker({ version: 1, completedAt: now, migratedCount: 0 });
    } catch {
      // fail-open when routing.db unavailable
    }
    return {
      status: "noop_no_legacy",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      pendingOfflineConnections: [],
    };
  }

  // Resolve verified snapshots per connection (never touches store if router is offline).
  const snapshotsByConnection: Record<string, readonly VirtualAccountSnapshot[] | undefined> = {
    ...opts.snapshotsByConnection,
  };
  const adapterIdByConnection: Record<string, string> = {
    ...opts.adapterIdByConnection,
  };
  const connections = new Map<string, string>();
  for (const entry of legacyEntries) {
    connections.set(entry.connectionProfileId, entry.connectionProvider);
  }
  for (const [connectionProfileId, connectionProvider] of connections) {
    if (snapshotsByConnection[connectionProfileId] !== undefined) {
      adapterIdByConnection[connectionProfileId] ??= connectionProvider;
      continue;
    }
    if (opts.skipLiveRead) {
      const cached = getRouterManagementView(connectionProvider);
      if (cached) {
        const knownPrefixesByRef: Record<string, string> = {};
        for (const entry of legacyEntries) {
          if (entry.connectionProfileId === connectionProfileId && entry.ref) {
            knownPrefixesByRef[entry.ref] = entry.prefix;
          }
        }
        snapshotsByConnection[connectionProfileId] = snapshotsFromRouterManagementView(cached, {
          knownPrefixesByRef,
          operatorScoped: true,
        });
      }
      adapterIdByConnection[connectionProfileId] ??= connectionProvider;
      continue;
    }
    const resolved = await resolveLiveSnapshotsForConnection({
      connectionProfileId,
      connectionProvider,
      store: initialStore,
      getProvider: opts.getProvider,
      getAdapter: opts.getAdapter,
      resolveManagementKey: opts.resolveManagementKey,
      fetchFn: opts.fetchFn,
      now: nowFn,
    });
    snapshotsByConnection[connectionProfileId] = resolved.snapshots;
    adapterIdByConnection[connectionProfileId] = resolved.adapterId;
  }

  // Pre-compute redirect tables on a dry-run clone so we can persist `migrated_profiles` and
  // `migrated_model_refs` to routing.db BEFORE replacing auth-profiles.json (crash-safe order).
  const previewStore = structuredClone(initialStore);
  const preview = applyVirtualAccountMigrationToStore(previewStore, {
    snapshotsByConnection,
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
      pendingOfflineConnections: preview.skippedOfflineConnections,
    };
  }

  // Step 1 (crash-safe): write redirect tables to routing.db before mutating auth-profiles.json.
  try {
    if (Object.keys(preview.migratedProfiles).length > 0) {
      writeMigratedProfiles(preview.migratedProfiles, now);
    }
    if (Object.keys(preview.migratedModelRefs).length > 0) {
      writeMigratedModelRefs(preview.migratedModelRefs, now);
    }
  } catch (err) {
    log.warn(`evt=virtual_account_migration_redirects_write_failed err=${String(err)}`);
  }

  // Step 2 (atomic lock): rewrite auth-profiles.json in one locked store update.
  let applied: StoreMigrationResult | undefined;
  let finalStoreSnapshot: AuthProfileStore | undefined;
  const saved = await updateAuthProfileStoreWithLock({
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    updater: (liveStore) => {
      const outcome = applyVirtualAccountMigrationToStore(liveStore, {
        snapshotsByConnection,
        adapterIdByConnection,
        now,
      });
      applied = outcome;
      if (outcome.changed) {
        finalStoreSnapshot = structuredClone(liveStore);
      }
      return outcome.changed;
    },
  });

  if (!saved || !applied) {
    return {
      status: "store_unavailable",
      migratedCount: 0,
      migratedProfiles: {},
      migratedModelRefs: {},
      failedClosedIds: [],
      pendingOfflineConnections: preview.skippedOfflineConnections,
    };
  }

  // Re-sync redirect tables if liveStore differed from previewStore.
  try {
    if (Object.keys(applied.migratedProfiles).length > 0) {
      writeMigratedProfiles(applied.migratedProfiles, now);
    }
    if (Object.keys(applied.migratedModelRefs).length > 0) {
      writeMigratedModelRefs(applied.migratedModelRefs, now);
    }
  } catch (err) {
    log.warn(`evt=virtual_account_migration_redirects_sync_failed err=${String(err)}`);
  }

  // Step 3: seed/rewrite Default Pool & rewrite harnessPool:* / routing_rules / routing_settings in routing.db.
  seedOrUpdateRoutingStoreAfterMigration({
    store: finalStoreSnapshot ?? initialStore,
    preMigrationOrder: applied.preMigrationOrder,
    migratedProfiles: applied.migratedProfiles,
    migratedModelRefs: applied.migratedModelRefs,
    migratedNewIds: applied.migratedNewIds,
    now,
  });

  const profileMap = new Map(Object.entries(applied.migratedProfiles));
  const modelRefMap = new Map(Object.entries(applied.migratedModelRefs));
  if (profileMap.size > 0 || modelRefMap.size > 0) {
    const rewrite = buildRoutingRewriteForMigration(profileMap, modelRefMap);
    await retargetRoutingReferences(rewrite, { apply: true }).catch((err) => {
      log.warn(`evt=virtual_account_migration_routing_rewrite_error err=${String(err)}`);
    });
  }

  // Step 4: stamp idempotent marker ONLY when no connections were left deferred offline.
  const migratedCount = Object.keys(applied.migratedProfiles).length;
  if (applied.skippedOfflineConnections.length === 0) {
    try {
      writeVirtualAccountMigrationMarker({ version: 1, completedAt: now, migratedCount });
    } catch (err) {
      log.warn(`evt=virtual_account_migration_marker_write_failed err=${String(err)}`);
    }
  }

  log.info(
    `evt=virtual_account_migration_done status=${applied.skippedOfflineConnections.length > 0 ? "partial_offline" : "migrated"} migrated=${migratedCount} modelRefs=${Object.keys(applied.migratedModelRefs).length} failedClosed=${applied.failedClosedIds.length} offline=${applied.skippedOfflineConnections.length}`,
  );

  return {
    status: applied.skippedOfflineConnections.length > 0 ? "partial_offline" : "migrated",
    migratedCount,
    migratedProfiles: applied.migratedProfiles,
    migratedModelRefs: applied.migratedModelRefs,
    failedClosedIds: applied.failedClosedIds,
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
}): void {
  try {
    const existingDefault = readDefaultAccountPool();
    const resolveProvider = (profileId: string): string | undefined =>
      params.store.profiles?.[profileId]?.provider;
    if (!existingDefault) {
      const legacyProviderOrder = readRoutingTable().providerOrder ?? [];
      const mappedOrderByProvider = mapLegacyOrderForPoolSeed(params.preMigrationOrder, params.migratedProfiles);
      const allProfileIds = Object.keys(params.store.profiles ?? {});
      seedDefaultAccountPoolFromLegacy({
        providerOrder: legacyProviderOrder,
        accountOrderByProvider: mappedOrderByProvider,
        allProfileIds,
        resolveProvider,
        now: params.now,
      });
    } else {
      rewriteProfilesInAccountPools(params.migratedProfiles, {
        appendToDefault: params.migratedNewIds,
        now: params.now,
      });
    }
  } catch (err) {
    log.warn(`evt=virtual_account_migration_pool_update_failed err=${String(err)}`);
  }
}

/** Test isolation only. */
export function resetVirtualAccountMigrationForTests(): void {
  migrationInFlight = null;
}
