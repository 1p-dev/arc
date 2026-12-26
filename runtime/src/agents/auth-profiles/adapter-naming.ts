/**
 * Unified virtual-account naming built on `VirtualAccountAdapter.nameAccounts`
 * (D-1203, 01-adapter-and-accounts.md §2).
 *
 * Replaces `router-account-naming.ts`, `router-account-naming.runtime.ts`,
 * `router-account-names.ts`, `router-accounts/name.ts`, and `router-accounts/name.runtime.ts`
 * with one consent-checked, rate-limited entrypoint calling `adapter.nameAccounts(conn, refs)`.
 */

import {
  hasRouterAutoNamingConsent,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
  resolveRouterAutoNamingConsent,
  withRouterPanelMeta,
} from "../../gateway/router-panel/config.js";
import { guardRouterManagementFetch } from "../../gateway/router-panel/management-hold.js";
import {
  resolveRouterManagementUsageKey,
  type RouterManagementUsageKey,
} from "../../gateway/router-panel/usage-key.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitCatalogChanged } from "../providers/events.js";
import type { RouterManagementAccount, RouterManagementView } from "../providers/router-provider.types.js";
import { getProvider as getProviderDefault, upsertProvider, type ProviderRecord } from "../providers/store.js";
import {
  isValidAdapterPrefix,
  parseVirtualAccountProfileId,
  setAdapterSnapshots,
  type AdapterAccountListing,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import {
  readAdapterAccountHighWater,
  readPendingRouterDrops,
  readRemovedAccounts,
  recordAdapterAccountHighWater,
} from "../routing/removed-accounts.js";
import {
  adapterConnectionProfileId,
  knownPrefixesByRefForConnection,
  resolveVirtualAccountAdapterForProvider,
  syncAdapterAccounts,
} from "./adapter-sync.js";
import { snapshotsFromRouterManagementView } from "./migrate-virtual-accounts.js";
import { ensureAuthProfileStore } from "./store.js";

const log = createSubsystemLogger("adapter-naming");

/** How the Vault's audit names the key read for a naming run. */
export const ROUTER_NAMING_WRITE_PURPOSE = "name the accounts behind the router";

/** The whole naming call (list + prefix writes) gets this long. */
export const ROUTER_NAMING_TIMEOUT_MS = 30_000;

/** Minimum gap between repeated automatic naming attempts on the same router+link. */
export const ROUTER_AUTO_NAME_FLOOR_MS = 5 * 60_000;

const MAX_MODELS_PER_ACCOUNT = 512;
const ARC_NAME_RE = /^a([1-9]\d{0,6})$/u;
const VERIFY_ATTEMPTS = 3;
const VERIFY_GAP_MS = 1_000;

export type AdapterAccountNameState = "named" | "unnamed" | "unknown";

/** Whether a listed snapshot has a prefix, can be safely named, or can't be told (0 models / cut list / slashed ids). */
export function snapshotAccountNameState(
  snapshot: Pick<VirtualAccountSnapshot, "prefix" | "servedModels">,
): AdapterAccountNameState {
  if (snapshot.prefix?.trim()) {
    return "named";
  }
  const ids = snapshot.servedModels;
  if (ids.length === 0 || ids.length >= MAX_MODELS_PER_ACCOUNT || ids.some((id) => id.includes("/"))) {
    return "unknown";
  }
  return "unnamed";
}

/** Whether a legacy `RouterManagementAccount` has a prefix, can be named, or can't be told. */
export function routerAccountNameState(
  account: Pick<RouterManagementAccount, "prefix" | "models">,
): AdapterAccountNameState {
  if (account.prefix) {
    return "named";
  }
  const ids = account.models.map((m) => m.id);
  if (ids.length === 0 || ids.length >= MAX_MODELS_PER_ACCOUNT || ids.some((id) => id.includes("/"))) {
    return "unknown";
  }
  return "unnamed";
}

/** Refs of unnamed accounts from a legacy `RouterManagementView` (for panel/tool UI). */
export function unnamedRouterAccountRefs(view: RouterManagementView | undefined): string[] {
  return (view?.accounts ?? [])
    .filter((account) => routerAccountNameState(account) === "unnamed")
    .map((account) => account.ref);
}

/** Refs of unnamed accounts from `VirtualAccountSnapshot[]`. */
export function unnamedSnapshotAccountRefs(snapshots: readonly VirtualAccountSnapshot[] | undefined): string[] {
  return (snapshots ?? []).filter((snap) => snapshotAccountNameState(snap) === "unnamed").map((snap) => snap.ref);
}

/**
 * Plan stable `a<n>` prefixes for unnamed snapshots starting from `nextNumber`,
 * skipping any prefix already held by live snapshots, stored virtual/legacy profiles,
 * or previously removed virtual accounts for this adapter (across all upstream providers).
 */
export function planAdapterAccountNames(params: {
  provider: string;
  adapterId?: string;
  snapshots: readonly VirtualAccountSnapshot[];
  nextNumber: number;
  storedProfileIds?: ReadonlySet<string>;
  removedProfileIds?: Iterable<string>;
  excludeRefs?: ReadonlySet<string>;
}): {
  refs: string[];
  preferredPrefixes: Record<string, string>;
  existingPrefixes: Set<string>;
  nextNumber: number;
} {
  const usedNumbers = new Set<number>();
  const existingPrefixes = new Set<string>();
  const normalizedAdapter = (params.adapterId ?? params.provider).trim().toLowerCase();
  const providerPrefix = `${params.provider.trim().toLowerCase()}:`;
  let maxRemovedNumber = 0;

  for (const snap of params.snapshots) {
    const p = snap.prefix?.trim();
    if (p) {
      existingPrefixes.add(p.toLowerCase());
      const match = ARC_NAME_RE.exec(p);
      if (match?.[1]) {
        usedNumbers.add(Number(match[1]));
      }
    }
  }
  for (const id of params.storedProfileIds ?? []) {
    const parsedVia = parseVirtualAccountProfileId(id);
    if (parsedVia) {
      existingPrefixes.add(parsedVia.prefix.toLowerCase());
      const match = ARC_NAME_RE.exec(parsedVia.prefix);
      if (match?.[1]) {
        usedNumbers.add(Number(match[1]));
      }
      continue;
    }
    if (id.toLowerCase().startsWith(providerPrefix)) {
      const suffix = id.slice(providerPrefix.length);
      existingPrefixes.add(suffix.toLowerCase());
      const match = ARC_NAME_RE.exec(suffix);
      if (match?.[1]) {
        usedNumbers.add(Number(match[1]));
      }
    }
  }
  const blockedProfileIds = params.removedProfileIds ?? [
    ...readRemovedAccounts().keys(),
    ...readPendingRouterDrops().keys(),
  ];
  for (const id of blockedProfileIds) {
    const parsedVia = parseVirtualAccountProfileId(id);
    if (parsedVia && parsedVia.adapter.toLowerCase() === normalizedAdapter) {
      existingPrefixes.add(parsedVia.prefix.toLowerCase());
      const match = ARC_NAME_RE.exec(parsedVia.prefix);
      if (match?.[1]) {
        const num = Number(match[1]);
        usedNumbers.add(num);
        if (num > maxRemovedNumber) {
          maxRemovedNumber = num;
        }
      }
    }
  }

  const highWater = readAdapterAccountHighWater(normalizedAdapter);
  let next = Math.max(1, Math.floor(params.nextNumber), maxRemovedNumber + 1, highWater + 1);
  const refs: string[] = [];
  const preferredPrefixes: Record<string, string> = {};

  for (const ref of unnamedSnapshotAccountRefs(params.snapshots)) {
    if (params.excludeRefs?.has(ref)) {
      continue;
    }
    while (usedNumbers.has(next) || existingPrefixes.has(`a${next}`)) {
      next += 1;
    }
    const prefix = `a${next}`;
    if (!isValidAdapterPrefix(prefix)) {
      break;
    }
    refs.push(ref);
    preferredPrefixes[ref] = prefix;
    usedNumbers.add(next);
    next += 1;
  }

  return { refs, preferredPrefixes, existingPrefixes, nextNumber: next };
}

export type RouterNamingResult =
  | {
      ok: true;
      named: Array<{ ref: string; prefix: string }>;
      unverified: Array<{ ref: string; prefix: string }>;
      skipped: Array<{ ref: string; reason: string }>;
      unknown: string[];
    }
  | {
      ok: false;
      code: "not_linked" | "no_owner" | "key_unavailable" | "key_held" | "read_failed" | "busy" | "write_failed";
      message: string;
      leftNamed?: Array<{ ref: string; prefix: string }>;
    };

export type AdapterNamingParams = {
  by: string;
  grantConsent?: boolean;
  requireConsent?: boolean;
  skipRefresh?: boolean;
  excludeRefs?: ReadonlySet<string>;
  initialSnapshots?: readonly VirtualAccountSnapshot[];
  initialView?: RouterManagementView;
};

export type AdapterNamingDeps = {
  getProvider?: (id: string) => ProviderRecord | undefined;
  saveProvider?: (record: ProviderRecord) => void;
  resolveAdapter?: (provider: string, record?: ProviderRecord) => VirtualAccountAdapter | undefined;
  resolveKey?: (provider: string) => Promise<RouterManagementUsageKey>;
  onVerifiedSnapshots?: (snapshots: readonly VirtualAccountSnapshot[], listing?: AdapterAccountListing) => void;
  refreshAfter?: (provider: string) => Promise<void>;
  storedProfileIds?: () => ReadonlySet<string>;
  removedProfileIds?: () => Iterable<string>;
  fetchFn?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const running = new Map<string, Promise<RouterNamingResult>>();

/**
 * Name every unnamed account behind an adapter connection by delegating to
 * `VirtualAccountAdapter.nameAccounts`. Single-flight per provider, never throws.
 */
export async function nameAdapterAccounts(
  provider: string,
  params: AdapterNamingParams,
  deps: AdapterNamingDeps = {},
): Promise<RouterNamingResult> {
  const id = provider.trim().toLowerCase();
  if (running.has(id)) {
    return { ok: false, code: "busy", message: `Arc is already naming ${provider}'s accounts.` };
  }
  const run = nameOnce(provider, params, deps).catch(
    (error): RouterNamingResult => ({
      ok: false,
      code: "write_failed",
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  running.set(id, run);
  try {
    return await run;
  } finally {
    running.delete(id);
  }
}

export function resetAdapterNamingForTests(): void {
  running.clear();
}

function saveProviderDefault(record: ProviderRecord): void {
  upsertProvider(
    {
      id: record.id,
      type: record.type,
      baseUrl: record.baseUrl,
      api: record.api,
      enabled: record.enabled,
      discovery: record.discovery,
      meta: record.meta,
    },
    "operator",
  );
}

function defaultStoredProfileIds(): ReadonlySet<string> {
  return new Set(Object.keys(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles));
}

async function defaultRefreshAfter(
  provider: string,
  getProvider: (id: string) => ProviderRecord | undefined,
  adapter: VirtualAccountAdapter,
  snapshots?: readonly VirtualAccountSnapshot[],
  listing?: AdapterAccountListing,
): Promise<void> {
  if (snapshots) {
    await syncAdapterAccounts({ provider, adapter, snapshots, ...(listing ? { listing } : {}) }).catch(() => {});
  }
  const record = getProvider(provider);
  if (record) {
    const { refreshProviderDiscovery } = await import("../providers/discovery-cache.js");
    await refreshProviderDiscovery({ providers: [record], forceManagementRead: true }).catch(() => {});
  }
}

async function nameOnce(
  provider: string,
  params: AdapterNamingParams,
  deps: AdapterNamingDeps,
): Promise<RouterNamingResult> {
  const getProvider = deps.getProvider ?? getProviderDefault;
  const record = getProvider(provider);
  const linkedItemId = record ? readRouterPanelMeta(record.meta)?.managementKeyVaultItemId : undefined;
  if (!record || !linkedItemId) {
    return { ok: false, code: "not_linked", message: `${provider} has no management key linked.` };
  }
  if (!record.enabled) {
    return { ok: false, code: "not_linked", message: `${provider} is switched off, so Arc names nothing behind it.` };
  }
  if (params.requireConsent && resolveRouterAutoNamingConsent(record) === "none") {
    return { ok: false, code: "not_linked", message: `${provider} has no consent for automatic account naming.` };
  }
  const adapter = (deps.resolveAdapter ?? resolveVirtualAccountAdapterForProvider)(provider, record);
  if (!adapter) {
    return { ok: false, code: "no_owner", message: `${provider}'s accounts can't be named from here.` };
  }
  const key = await (
    deps.resolveKey ?? ((p) => resolveRouterManagementUsageKey(p, { purpose: ROUTER_NAMING_WRITE_PURPOSE }))
  )(provider);
  if (!key.ok || !key.secret.trim()) {
    return {
      ok: false,
      code: "key_unavailable",
      message: key.ok ? "The management key is empty." : key.linked ? key.message : "No management key is linked.",
    };
  }
  const now = deps.now ?? Date.now;
  const guard = guardRouterManagementFetch({
    provider,
    managementKey: key.secret,
    fetchFn: deps.fetchFn ?? fetch,
    now,
  });
  if (guard.heldUntil() !== undefined) {
    return {
      ok: false,
      code: "key_held",
      message: "The router refused this management key, so Arc is not sending it again for now.",
    };
  }

  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const connectionProfileId = adapterConnectionProfileId(store, provider) ?? `${provider.trim().toLowerCase()}:default`;
  const knownPrefixesByRef = knownPrefixesByRefForConnection(store, connectionProfileId);
  const baseConn: AdapterConnectionContext = {
    connectionProfileId,
    providerId: provider,
    baseUrl: record.baseUrl ?? `${key.routerRoot}/v1`,
    managementRoot: key.routerRoot,
    managementToken: key.secret, // secret-scan-ok: runtime value from Vault
    managementFetch: guard.fetchFn,
    managementHeldUntil: guard.heldUntil,
    timeoutMs: ROUTER_NAMING_TIMEOUT_MS,
    now,
    operatorScoped: true,
    knownPrefixesByRef,
  };

  let initialSnapshots: readonly VirtualAccountSnapshot[] | undefined = params.initialSnapshots;
  if (!initialSnapshots && params.initialView) {
    initialSnapshots = snapshotsFromRouterManagementView(params.initialView, {
      knownPrefixesByRef,
      operatorScoped: true,
    });
  }
  if (!initialSnapshots) {
    try {
      initialSnapshots = await adapter.listAccounts(baseConn);
    } catch {
      return { ok: false, code: "read_failed", message: `${provider}'s accounts could not be read.` };
    }
  }

  const unknown = initialSnapshots
    .filter((snap) => snapshotAccountNameState(snap) === "unknown")
    .map((snap) => snap.ref);

  const stored = (deps.storedProfileIds ?? defaultStoredProfileIds)();

  // Re-check row after read: switched off, replaced key, moved root, or lost consent aborts cleanly.
  const latest = getProvider(provider);
  const latestMeta = latest ? readRouterPanelMeta(latest.meta) : undefined;
  const latestRoot = latest ? normalizeRouterUpstreamRootUrl(latest.baseUrl) : undefined;
  const latestConsent = params.requireConsent ? resolveRouterAutoNamingConsent(latest) : undefined;
  if (
    !latest ||
    !latest.enabled ||
    latestMeta?.managementKeyVaultItemId !== linkedItemId ||
    latestRoot !== normalizeRouterUpstreamRootUrl(record.baseUrl) ||
    (params.requireConsent && latestConsent === "none")
  ) {
    return {
      ok: false,
      code: "not_linked",
      message: `${provider} changed while its accounts were read (switched off, another key or another address), so nothing was named.`,
    };
  }

  const saveProvider = deps.saveProvider ?? saveProviderDefault;
  const nextConsent =
    (params.grantConsent || latestConsent === "carried") && latestRoot
      ? { routerRoot: latestRoot, managementKeyVaultItemId: linkedItemId }
      : latestMeta?.namingConsent;
  const counter = latestMeta?.nextAccountNumber ?? 1;
  const plan = planAdapterAccountNames({
    provider,
    adapterId: adapter.id,
    snapshots: initialSnapshots,
    nextNumber: counter,
    storedProfileIds: stored,
    ...(deps.removedProfileIds ? { removedProfileIds: deps.removedProfileIds() } : {}),
    ...(params.excludeRefs?.size ? { excludeRefs: params.excludeRefs } : {}),
  });

  if (plan.refs.length === 0) {
    if (params.grantConsent && nextConsent && resolveRouterAutoNamingConsent(latest) !== "saved") {
      saveProvider({
        ...latest,
        meta: withRouterPanelMeta(latest.meta, { ...latestMeta, namingConsent: nextConsent }),
      });
    }
    return { ok: true, named: [], unverified: [], skipped: [], unknown };
  }

  // Reserve account numbers before writing so a partial failure never reuses a number.
  saveProvider({
    ...latest,
    meta: withRouterPanelMeta(latest.meta, {
      ...latestMeta,
      nextAccountNumber: plan.nextNumber,
      ...(nextConsent ? { namingConsent: nextConsent } : {}),
    }),
  });
  recordAdapterAccountHighWater(adapter.id, plan.nextNumber - 1);

  const write = await adapter
    .nameAccounts(
      {
        ...baseConn,
        preferredPrefixes: plan.preferredPrefixes,
        existingPrefixes: plan.existingPrefixes,
      },
      plan.refs,
    )
    .catch((error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
      results: [] as Array<{ ref: string; prefix: string; outcome: "named" | "skipped" | "failed"; reason?: string }>,
    }));

  const results = write.results ?? [];
  const named = results.filter((r) => r.outcome === "named").map(({ ref, prefix }) => ({ ref, prefix }));
  const skipped = results.filter((r) => r.outcome === "skipped").map((r) => ({ ref: r.ref, reason: r.reason ?? "" }));

  if (!write.ok) {
    log.warn(`evt=adapter_accounts_naming_failed provider=${provider} by=${params.by} named=${named.length}`);
    if (!params.skipRefresh) {
      await (deps.refreshAfter ?? ((p) => defaultRefreshAfter(p, getProvider, adapter)))(provider).catch(() => {});
    }
    return {
      ok: false,
      code: "write_failed",
      message: `Naming stopped: ${write.error}.${
        named.length > 0 ? ` ${named.map((n) => n.prefix).join(", ")} were named before the stop.` : ""
      }`,
      ...(named.length > 0 ? { leftNamed: named } : {}),
    };
  }

  log.info(
    `evt=adapter_accounts_named provider=${provider} by=${params.by} named=${named.length} skipped=${skipped.length} unknown=${unknown.length}`,
  );

  // Verify newly assigned prefixes via `adapter.listAccounts`.
  const shown = new Set<string>();
  let lastSnapshots: VirtualAccountSnapshot[] | undefined;
  let lastListing: AdapterAccountListing | undefined;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < VERIFY_ATTEMPTS && shown.size < named.length; attempt += 1) {
    if (guard.heldUntil() !== undefined) {
      break;
    }
    if (attempt > 0) {
      await sleep(VERIFY_GAP_MS);
    }
    try {
      let listing: AdapterAccountListing | undefined;
      const fresh = await adapter.listAccounts({
        ...baseConn,
        onListing: (read) => {
          listing = read;
        },
      });
      lastSnapshots = fresh;
      lastListing = listing;
      for (const { ref, prefix } of named) {
        if (fresh.some((snap) => snap.ref === ref && snap.prefix === prefix)) {
          shown.add(ref);
        }
      }
    } catch {
      if (guard.heldUntil() !== undefined) {
        break;
      }
    }
  }
  if (lastSnapshots) {
    setAdapterSnapshots(provider, lastSnapshots);
    deps.onVerifiedSnapshots?.(lastSnapshots, lastListing);
  }
  if (!params.skipRefresh) {
    await (deps.refreshAfter ?? ((p) => defaultRefreshAfter(p, getProvider, adapter, lastSnapshots, lastListing)))(
      provider,
    ).catch((error: unknown) => {
      log.warn(
        `adapter naming refresh failed for ${provider}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    emitCatalogChanged("router.accounts.named");
  }

  return {
    ok: true,
    named: named.filter((n) => shown.has(n.ref)),
    unverified: named.filter((n) => !shown.has(n.ref)),
    skipped,
    unknown,
  };
}

// ── Automatic consent-checked post-read naming ──────────────────────────────

type AutoNameState = {
  link: string;
  lastAttemptAt?: number;
  lastFailed: boolean;
  lastAttemptRefs: Set<string>;
  unwritableRefs: Set<string>;
};

const autoStateByProvider = new Map<string, AutoNameState>();

function autoStateFor(id: string, link: string): AutoNameState {
  const existing = autoStateByProvider.get(id);
  if (existing && existing.link === link) {
    return existing;
  }
  const fresh: AutoNameState = {
    link,
    lastFailed: false,
    lastAttemptRefs: new Set(),
    unwritableRefs: new Set(),
  };
  autoStateByProvider.set(id, fresh);
  return fresh;
}

export type AdapterAutoNameDeps = {
  getProvider?: (id: string) => ProviderRecord | undefined;
  nameAccounts?: (
    provider: string,
    params: AdapterNamingParams,
    deps?: AdapterNamingDeps,
  ) => Promise<RouterNamingResult>;
  now?: () => number;
};

/**
 * Automatically name unnamed accounts behind a consented adapter connection after a read,
 * delegating through `nameAdapterAccounts` -> `VirtualAccountAdapter.nameAccounts`.
 * Never throws; returns updated snapshots when verified, else `undefined`.
 */
export async function autoNameAdapterAccountsAfterRead(
  provider: string,
  view: RouterManagementView | undefined,
  deps: AdapterAutoNameDeps = {},
  snapshots?: readonly VirtualAccountSnapshot[],
): Promise<{
  view: RouterManagementView | undefined;
  snapshots?: readonly VirtualAccountSnapshot[];
  /** What the read behind new `snapshots` listed. */
  listing?: AdapterAccountListing;
}> {
  if (!view && (!snapshots || snapshots.length === 0)) {
    return { view: undefined };
  }
  const unnamed = snapshots ? unnamedSnapshotAccountRefs(snapshots) : unnamedRouterAccountRefs(view);
  if (unnamed.length === 0) {
    return { view, ...(snapshots ? { snapshots } : {}) };
  }
  const record = (deps.getProvider ?? getProviderDefault)(provider);
  if (!hasRouterAutoNamingConsent(record)) {
    return { view, ...(snapshots ? { snapshots } : {}) };
  }
  const meta = readRouterPanelMeta(record?.meta);
  const root = normalizeRouterUpstreamRootUrl(record?.baseUrl);
  if (!meta?.managementKeyVaultItemId || !root) {
    return { view, ...(snapshots ? { snapshots } : {}) };
  }
  const id = provider.trim().toLowerCase();
  const state = autoStateFor(id, `${meta.managementKeyVaultItemId}\u0000${root}`);
  const candidates = unnamed.filter((ref) => !state.unwritableRefs.has(ref));
  if (candidates.length === 0) {
    return { view, ...(snapshots ? { snapshots } : {}) };
  }
  const now = (deps.now ?? Date.now)();
  if (state.lastAttemptAt !== undefined && now - state.lastAttemptAt < ROUTER_AUTO_NAME_FLOOR_MS) {
    const hasNewCandidate = !state.lastFailed && candidates.some((ref) => !state.lastAttemptRefs.has(ref));
    if (!hasNewCandidate) {
      return { view, ...(snapshots ? { snapshots } : {}) };
    }
  }
  state.lastAttemptAt = now;
  state.lastAttemptRefs = new Set(candidates);

  let verifiedSnapshots: readonly VirtualAccountSnapshot[] | undefined;
  let verifiedListing: AdapterAccountListing | undefined;
  try {
    const result = await (deps.nameAccounts ?? nameAdapterAccounts)(
      provider,
      {
        by: "discovery",
        requireConsent: true,
        skipRefresh: true,
        excludeRefs: state.unwritableRefs,
        ...(snapshots ? { initialSnapshots: snapshots } : { initialView: view }),
      },
      {
        onVerifiedSnapshots: (snaps, listing) => {
          verifiedSnapshots = snaps;
          verifiedListing = listing;
        },
      },
    );
    if (!result.ok) {
      state.lastFailed = true;
      if (result.code !== "busy") {
        log.warn(`evt=adapter_auto_naming_skipped provider=${provider} code=${result.code}`);
      }
      return { view };
    }
    state.lastFailed = false;
    for (const entry of result.skipped) {
      if (entry.reason === "not_writable") {
        state.unwritableRefs.add(entry.ref);
      }
    }
    return {
      view,
      ...(verifiedSnapshots ? { snapshots: verifiedSnapshots } : {}),
      ...(verifiedListing ? { listing: verifiedListing } : {}),
    };
  } catch (error) {
    state.lastFailed = true;
    log.warn(
      `evt=adapter_auto_naming_error provider=${provider} error=${error instanceof Error ? error.message : String(error)}`,
    );
    return { view };
  }
}

export function resetAdapterAutoNamingForTests(): void {
  autoStateByProvider.clear();
}
