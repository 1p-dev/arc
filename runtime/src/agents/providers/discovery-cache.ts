import { isOperatorDisableActive, isProviderSwitchedOff } from "../../canon/availability.js";
import {
  isPlayerOnePlanAccount,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  PLAYER_ONE_PLAN_META_KEY,
  playerOnePlanIdOfProfile,
  playerOnePlanProfilePrefix,
} from "../../canon/player-one-plans.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { readRouterPanelMeta } from "../../gateway/router-panel/config.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  isVirtualAccountCredential,
  listProfilesForProvider,
  loadAuthProfileStore,
  loadAuthProfileStoreForRuntime,
  resolveAuthProfileOrder,
  type AuthProfileStore,
} from "../auth-profiles.js";
import { accountUsableInArc } from "../auth-profiles/account-use-refusal.js";
import type { AdapterAccountsSyncResult } from "../auth-profiles/adapter-sync.js";
import { storedSecretRefOf } from "../auth-profiles/machine-sign-in-credential.js";
import { hasVaultCutoverForProvider, resolveApiKeyForProvider } from "../model-auth.js";
import { normalizeProviderId } from "../model-selection.js";
import {
  discoverOllamaModels,
  discoverOpenAICompatibleLocalModels,
  type ProviderDiscoveryFailure,
} from "../models-config.providers.discovery.js";
import { OUTSIDE_ANY_TURN, runOutsideAnyTurn } from "../turn-use-scope.js";
import { normalizeCliProxyBaseUrl } from "./cliproxy-wire.js";
import {
  clearDiscoveredModelMetadata,
  retainDiscoveredModelIds,
  retainDiscoveredModelMetadataFor,
} from "./discovered-model-metadata.js";
import { emitCatalogChanged, emitProviderCredentialRefused } from "./events.js";
import { getKnownProvider, isCuratedKnownProvider, officialProviderEndpoints } from "./known-providers.js";
import {
  forgetAccountModelLists,
  recordAccountModelList,
  resetAccountModelListsForTests,
  retainAccountModelLists,
  unionAccountModelLists,
} from "./router-account-lists.js";
import {
  providerDeclaresRouterDiscovery,
  providerListsModelsPerKey,
  providerReadsRouterManagement,
} from "./router-discovery.js";
import type { DiscoveredRouterModelRaw, RouterManagementView } from "./router-provider.types.js";
import { readRouterSyncFailure } from "./router-sync-failure.js";
import { fixedOriginUrlKey } from "./sign-in-destination.js";
import { type ProviderRecord, readProviders } from "./store.js";
import { readOperatorDisabledProviderIds, switchedOffRouterOf } from "./switched-off.js";
import { clearAdapterSnapshotsForTests, getVirtualAccountAdapter } from "./virtual-account-adapter.js";

/**
 * A stored connection whose models come from its own live list: on, with an address, and not a curated built-in. A
 * router whose manifest declares per-key lists is centrally managed: it is discovered whatever its stored flag says,
 * its catalogue rows standing in only until an account has a list.
 */
export function isDiscoverableProvider(p: ProviderRecord): boolean {
  if (!p.enabled || !p.baseUrl) {
    return false;
  }
  if (providerListsModelsPerKey(p)) {
    return true;
  }
  return p.discovery && !isCuratedKnownProvider(p.id);
}

/**
 * Drops the recorded rows of every router that is no longer discoverable (removed, switched off, taken off discovery),
 * right when that changes rather than at the next discovery pass, so routing never offers its rows meanwhile.
 */
export function pruneDiscoveredRowsToLiveRouters(): void {
  let live: ProviderRecord[];
  try {
    live = readProviders().filter(isDiscoverableProvider);
  } catch {
    return;
  }
  retainDiscoveredModelMetadataFor(live.map((p) => p.id));
}

const log = createSubsystemLogger("providers-discovery");
let waitingTrialRouterSink: ((routerId: string) => Promise<unknown> | void) | null = null;
export function setWaitingTrialRouterSink(next: typeof waitingTrialRouterSink): void {
  waitingTrialRouterSink = next;
}

/**
 * Live model discovery for custom-URL providers (model-system v2 step 6).
 *
 * Providers with `discovery = true` in the store (ollama / openai_compat / vllm /
 * sglang -- operator-pointed endpoints) have no curated catalogue; their models
 * must be fetched from the endpoint. The per-run ModelRegistry build
 * (pi-model-discovery.ts `discoverModels`) is SYNCHRONOUS and on the dispatch hot
 * path, but discovery is async + network. So this is a STALE-WHILE-REVALIDATE
 * cache: `discoverModels` registers from the last snapshot synchronously
 * (`getDiscoveredModels`), and a background refresh (`maybeRefreshProviderDiscovery`)
 * tops the cache up when it goes stale -- never blocking dispatch.
 *
 * Fail-open + zero-cost-safe: a failed/timeout fetch keeps the prior snapshot
 * (never clears it), and the discovery functions stamp safe default costs so
 * pi-ai's guard-less calculateCost can't throw on a discovered row.
 *
 * Auth: each provider's api key is resolved from the canonical auth-profiles
 * store (where the connection-scrub credential migration put it) and passed to
 * the openai-compatible /models fetch, so auth-required self-hosted endpoints
 * (vllm/sglang/openai_compat behind a key) discover too. Local ollama needs no
 * key (its discovery call takes none). Keyless still works for open endpoints.
 */

/** How long a snapshot stays fresh before a background refresh is triggered. */
const REFRESH_TTL_MS = 5 * 60_000;

/**
 * Shorter retry window used when a discoverable provider has NO cached models
 * yet -- a cold cache right after a restart, or a transient boot-time discovery
 * failure. Without this, a single failed boot refresh would set lastRefreshAt
 * and then the 5-minute TTL would leave that provider invisible in the picker
 * for up to REFRESH_TTL_MS (the custom-provider "connected but 0 models" bug).
 * Once every discoverable provider is cached, the full TTL applies again.
 */
const UNCACHED_RETRY_MS = 30_000;

/**
 * Per-provider back-off after a FAILED discovery attempt (a refused status or a
 * thrown fetch -- never an endpoint that simply answers an empty list).
 *
 * Without it the cold-cache window above is a permanent 30-second retry loop for
 * any provider that can never populate the cache: the refresh only caches when
 * `models.length > 0`, so a provider whose credential is refused stays uncached
 * for ever and re-fetches on every dispatch-path registry build. On tenant-1a2b3c4e
 * that was `moonshot-kimi-api` answering 401 every 30-40 seconds for a whole
 * shakedown -- an unauthenticated retry loop pointed at an external vendor from
 * the tenant's datacentre IP (shakedown F4).
 *
 * The first retry stays at `UNCACHED_RETRY_MS`, so the transient case the short
 * window exists for -- an endpoint still booting -- still self-heals in thirty
 * seconds. Each further consecutive failure doubles the wait to a ceiling of
 * `DISCOVERY_BACKOFF_MAX_MS`. There is no timer and no poll: the back-off is a
 * decision the existing refresh makes when it runs, so a provider that is
 * backed off costs nothing at all rather than costing a cheaper poll.
 *
 * It is cleared by a success, and by `clearProviderDiscoveryBackoff` on the two
 * paths that mean the operator has changed something: a credential/connection
 * write (`providers.connect`) and a manual provider save (`providers.set`).
 */
const DISCOVERY_BACKOFF_MAX_MS = 30 * 60_000;

interface CacheEntry {
  models: ModelDefinitionConfig[];
  rawModels?: DiscoveredRouterModelRaw[];
  fetchedAt: number;
}

interface BackoffEntry {
  /** Consecutive failed attempts; the wait doubles with each one. */
  failures: number;
  /** No attempt before this stamp. */
  nextAttemptAt: number;
  /** One refused-credential notice per episode, not one per attempt. */
  notified: boolean;
  /** One "needs a key" log line per episode, kept apart so a key added later and refused still gets its notice. */
  needsKeyReported: boolean;
  /**
   * The endpoint refused (401/403) a request that carried no credential: it
   * needs a key the provider does not have, which is not a stored key being
   * refused (#881).
   */
  needsKey: boolean;
  /** True when the last failure was an auth refusal (401/403), with or without a credential. */
  authRefused: boolean;
}

const cache = new Map<string, CacheEntry>();
const emptyLists = new Map<string, string>();
const backoff = new Map<string, BackoffEntry>();
const lastAdapterSyncAt = new Map<string, number>();
const ADAPTER_SYNC_FLOOR_MS = 5 * 60_000;

/**
 * Routers re-read every minute, each until its stamp: every router for ten minutes after a gateway start, and one for
 * ten minutes after its list changed (it may have restarted). A router that starts without internet serves its built-in
 * list until it fetches the current one, and nothing tells Arc when it has.
 */
const rereadUntil = new Map<string, number>();
const REREAD_WINDOW_MS = 10 * 60_000;

function hasActiveSignedOutAccount(providerId: string, now: number): boolean {
  const normalized = providerId.trim().toLowerCase();
  const prefix = `${normalized}:`;
  const store = loadAuthProfileStoreForRuntime(undefined, {
    readOnly: true,
    allowKeychainPrompt: false,
    mode: "canonical-no-external-sync",
  });
  let disabled: ReadonlySet<string> | undefined;
  for (const [id, cred] of Object.entries(store.profiles ?? {})) {
    if (
      isVirtualAccountCredential(cred) &&
      cred.display?.status === "sign_in_failed" &&
      cred.via.connectionProfileId.toLowerCase().startsWith(prefix) &&
      (getVirtualAccountAdapter(cred.via.adapter)?.managementHold?.(cred.via.connectionProfileId, now)?.until ?? 0) <=
        now &&
      accountUsableInArc(store, id) &&
      !isOperatorDisableActive(store.operatorDisabled?.[id], now) &&
      switchedOffRouterOf(store, id, (disabled ??= readOperatorDisabledProviderIds())) === undefined &&
      !isProviderSwitchedOff(cred.provider, disabled, normalizeProviderId)
    ) {
      const keyId = readRouterPanelMeta(
        readProviders().find((row) => row.id.trim().toLowerCase() === normalized)?.meta,
      )?.managementKeyVaultItemId;
      return !(keyId && readRouterSyncFailure(providerId, keyId) === "key_refused");
    }
  }
  return false;
}

export function isRereadingRouter(providerId: string, now: number = Date.now()): boolean {
  return now < (rereadUntil.get(providerId) ?? 0) || hasActiveSignedOutAccount(providerId, now);
}

function isWithinAdapterSyncFloor(providerId: string, now: number): boolean {
  const lastAt = lastAdapterSyncAt.get(providerId.trim().toLowerCase());
  const floorMs = isRereadingRouter(providerId, now) ? UNCACHED_RETRY_MS : ADAPTER_SYNC_FLOOR_MS;
  return lastAt !== undefined && now - lastAt < floorMs;
}
const passReadOutcomes = new WeakMap<Promise<void>, Map<string, "ok" | "failed">>();
let refreshInFlight: Promise<void> | null = null;
let lastRefreshAt = 0;

function isBackedOff(providerId: string, now: number): boolean {
  const entry = backoff.get(providerId);
  return entry !== undefined && now < entry.nextAttemptAt;
}

function recordDiscoveryFailure(params: {
  providerId: string;
  /** Where the back-off is kept: the provider, or one account of a per-key router. */
  backoffKey?: string;
  profileId?: string;
  failure: ProviderDiscoveryFailure;
  /** Whether the request carried a credential. A refusal of a request that carried none refused no credential. */
  credentialSent: boolean;
  now: number;
}): void {
  const key = params.backoffKey ?? params.providerId;
  const previous = backoff.get(key);
  // A router being re-read waits only the first step each time. A refused key is never asked faster.
  const rereading = params.failure.kind !== "auth" && params.now < (rereadUntil.get(params.providerId) ?? 0);
  const failures = rereading ? 1 : (previous?.failures ?? 0) + 1;
  const waitMs = Math.min(UNCACHED_RETRY_MS * 2 ** (failures - 1), DISCOVERY_BACKOFF_MAX_MS);
  const needsKey = params.failure.kind === "auth" && !params.credentialSent;
  const authRefused = params.failure.kind === "auth";
  const entry: BackoffEntry = {
    failures,
    nextAttemptAt: params.now + waitMs,
    notified: previous?.notified ?? false,
    needsKeyReported: previous?.needsKeyReported ?? false,
    needsKey,
    authRefused,
  };
  backoff.set(key, entry);
  if (needsKey) {
    if (entry.needsKeyReported) {
      return;
    }
    // Nothing was sent, so nothing was refused: the endpoint wants a key this
    // provider does not have (a custom endpoint added with only its URL, #881).
    // No credential-refused notice, which would send the operator to replace a
    // key that does not exist; the state is readable through
    // `providerDiscoveryNeedsKey`, and one log line says what happened.
    entry.needsKeyReported = true;
    log.warn(
      `discovery for ${params.providerId}: the endpoint asks for a key (${params.failure.detail}) and discovery ` +
        `sent none; backing off, next attempt in ${Math.round(waitMs / 1000)}s`,
    );
    return;
  }
  if (params.failure.kind !== "auth" || entry.notified) {
    return;
  }
  // The key resolved and the endpoint refused it, so this is a wrong or expired
  // credential rather than a missing one, and no amount of retrying mends it.
  // Say so once, naming the account, and let the operator's own timeline carry
  // it instead of the log.
  entry.notified = true;
  emitProviderCredentialRefused({
    providerId: params.providerId,
    profileId: params.profileId,
    status: params.failure.status ?? 401,
  });
  log.warn(
    `discovery for ${params.providerId} refused the stored credential (${params.failure.detail}); ` +
      `backing off, next attempt in ${Math.round(waitMs / 1000)}s`,
  );
}

/**
 * True when the provider's last discovery attempt was refused (401/403) while
 * carrying no credential: the endpoint needs a key that is not there. Cleared
 * with the back-off, by a success or by the operator changing the provider.
 */
export function providerDiscoveryNeedsKey(providerId: string): boolean {
  return backoff.get(providerId)?.needsKey === true;
}

/**
 * Whether the provider's last discovery attempt was refused for auth (401/403), either carrying a key that the
 * endpoint rejected (`"refused"`) or carrying no key (`"needs_key"`). Cleared on a successful discovery or
 * `clearProviderDiscoveryBackoff`.
 */
export function providerDiscoveryAuthFailure(providerId: string): "refused" | "needs_key" | undefined {
  const entry = backoff.get(providerId);
  if (!entry?.authRefused) {
    return undefined;
  }
  return entry.needsKey ? "needs_key" : "refused";
}

/**
 * Drop the back-off for one provider (or all of them), so the next refresh asks
 * again immediately. Called from the provider RPCs that mean the operator has
 * changed the credential or asked for the connection to be re-made; there is no
 * time-based resume for a refusal, because time does not fix a refused key.
 */
/**
 * Forgets what one router's last discovery listed, its routing rows included: for a router deleted or moved to another
 * endpoint, whose old list must not be recorded again by a discovery pass before the new endpoint answers (#758).
 */
export function forgetProviderDiscovery(providerId: string): void {
  cache.delete(providerId);
  emptyLists.delete(providerId);
  void forgetAccountModelLists(providerId);
  clearDiscoveredModelMetadata(providerId);
}

export function clearProviderDiscoveryBackoff(providerId?: string): void {
  if (providerId === undefined) {
    backoff.clear();
    listWaits.clear();
    return;
  }
  backoff.delete(providerId);
  listWaits.delete(providerId);
  // A per-key router's accounts back off one by one (`accountBackoffKey`); a change to the provider clears them all.
  const accountPrefix = accountBackoffKey(providerId, "");
  for (const key of backoff.keys()) {
    if (key.startsWith(accountPrefix)) {
      backoff.delete(key);
    }
  }
}

/** Drop frozen auth snapshots and re-read discovery for providers whose on-disk account references `itemId`. */
export function refreshDiscoveryForVaultItem(itemId: string): void {
  const id = itemId.trim();
  if (!id) {
    return;
  }
  const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  const providers = new Set<string>();
  for (const cred of Object.values(store.profiles)) {
    const ref = storedSecretRefOf(cred);
    if (ref?.source === "vault" && ref.provider === "player-one" && ref.id === id) {
      providers.add(normalizeProviderId(cred.provider));
    }
  }
  if (providers.size === 0) {
    return;
  }
  clearRuntimeAuthProfileStoreSnapshots();
  const targets = discoverableProviders().filter((rec) => providers.has(normalizeProviderId(rec.id)));
  if (targets.length === 0) {
    return;
  }
  for (const rec of targets) {
    clearProviderDiscoveryBackoff(rec.id);
  }
  void refreshProviderDiscovery({ providers: targets, preserveManagementViewOnFailure: true }).catch(() => {});
}

/** Injectable discovery functions (tests supply fakes; the real fetch no-ops
 *  under VITEST, so DI is the only way to exercise the cache). */
export interface DiscoverFns {
  ollama: typeof discoverOllamaModels;
  openaiCompat: typeof discoverOpenAICompatibleLocalModels;
}

const realDiscover: DiscoverFns = {
  ollama: discoverOllamaModels,
  openaiCompat: discoverOpenAICompatibleLocalModels,
};

/** Resolve provider -> api key from the canonical auth-profiles store (the
 *  single store the credential migration writes to). Keyed by normalised
 *  provider id, matching how a provider record's id maps to its credential.
 *  Fail-open to {} (keyless discovery) on any error. A Player One AI plan
 *  account's key is never one: a `/models` list with it would show the plan's
 *  real model ids (trust review of #774, P1-1), so only the provider's other
 *  accounts are tried. */
export async function resolveStoredProviderApiKey(params: {
  provider: string;
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  agentDir: string;
  /** Told which profile supplied the key, so a caller can name the account when
   *  the endpoint refuses it. Not part of the return, which stays the key. */
  onResolved?: (profileId: string) => void;
}): Promise<string | undefined> {
  // Discovery reads the shared model list for no turn (T-1207), never for a pool's routing fence (D-1207 /
  // plans/account-pools-membership/plan.md step 3). Passing the provider's own profiles via `listed` resolves
  // router connections excluded from Default Pool (`isRouterConnectionAccount`) and keys added under a named pool
  // (T-1209-key-added-in-named-pool-discovery-keyless) without widening pool-fenced routing.
  const providerKey = normalizeProviderId(params.provider);
  const storedOrder = params.store.order?.[providerKey] ?? params.store.order?.[params.provider] ?? [];
  const configuredOrder = params.cfg?.auth?.order?.[providerKey] ?? params.cfg?.auth?.order?.[params.provider] ?? [];
  const listed = Array.from(
    new Set([...storedOrder, ...configuredOrder, ...listProfilesForProvider(params.store, params.provider)]),
  );
  const order = resolveAuthProfileOrder({
    cfg: params.cfg,
    store: params.store,
    provider: params.provider,
    listed,
  }).filter((profileId) => discoversWithPlanKey(profileId));
  let lastError: unknown;
  for (const profileId of order) {
    try {
      // Discovery reads the provider's model list for the shared cache, for no turn (T-1207): a run that starts a
      // refresh never shapes what the operator later sees, and the key serves the listing alone.
      const resolved = await runOutsideAnyTurn(() =>
        resolveApiKeyForProvider({
          provider: params.provider,
          cfg: params.cfg,
          store: params.store,
          agentDir: params.agentDir,
          profileId,
          turnContext: OUTSIDE_ANY_TURN,
        }),
      );
      if (resolved.apiKey) {
        params.onResolved?.(profileId);
        return resolved.apiKey;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (hasVaultCutoverForProvider(withoutTrialAccounts(params.store), params.provider)) {
    throw lastError ?? new Error(`Vault-backed credentials for provider "${params.provider}" are unavailable.`);
  }
  return undefined;
}

/**
 * Whether a discovery may ask with this account's key. Any account that is not a plan account may. A plan account may
 * only when it is Player One Provider's and the plan check's marker records its plan as paid: a trial plan's account,
 * moved or not yet moved off Player One Provider (the boot window, or a move still deferred), is never asked, since a
 * live list on its key would name the plan's real model (#774 trust review, P1-1; T-1207 two extensions review, P2).
 */
function discoversWithPlanKey(profileId: string): boolean {
  if (!isPlayerOnePlanAccount(profileId)) {
    return true;
  }
  if (!profileId.startsWith(playerOnePlanProfilePrefix(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID))) {
    return false;
  }
  const planId = playerOnePlanIdOfProfile(profileId);
  return planId !== undefined && paidPlanIds().has(planId);
}

function planCheckMeta(): Record<string, unknown> | undefined {
  const raw = readProviders().find((r) => r.id === PLAYER_ONE_PLAN_MARKER_PROVIDER_ID)?.meta?.[
    PLAYER_ONE_PLAN_META_KEY
  ];
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
}

function isWaitingTrialRouter(providerId: string): boolean {
  try {
    const waiting = planCheckMeta()?.waitingRouters;
    return Array.isArray(waiting) && waiting.includes(normalizeProviderId(providerId));
  } catch {
    return false;
  }
}

/** The plans the plan check's marker records as paid (`tier: "paid"`), read from its row. */
function paidPlanIds(): ReadonlySet<string> {
  const marker = planCheckMeta();
  const plans = Array.isArray(marker?.plans) ? (marker.plans as Array<{ id?: unknown; tier?: unknown }>) : [];
  return new Set(
    plans.filter((plan) => plan?.tier === "paid" && typeof plan.id === "string").map((plan) => plan.id as string),
  );
}

/**
 * The store without its Player One Trial accounts, which a discovery never uses: the trial's one model is the plan's,
 * and a live list on its key would show the real model's ids. A paid plan's account (Player One Provider's, real names)
 * lists its models like any key (T-1207 two extensions, step 3).
 */
function withoutTrialAccounts(store: AuthProfileStore): AuthProfileStore {
  const ids = Object.keys(store.profiles);
  if (!ids.some((profileId) => !discoversWithPlanKey(profileId))) {
    return store;
  }
  return {
    ...store,
    profiles: Object.fromEntries(Object.entries(store.profiles).filter(([id]) => discoversWithPlanKey(id))),
  };
}

/** A provider's discovery key plus the auth profile it came from, so a refusal
 *  notice can name the account rather than only the provider. */
export type ResolvedProviderKey = { apiKey: string; profileId?: string };

async function realResolveApiKeys(providers: ProviderRecord[]): Promise<Record<string, ResolvedProviderKey>> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return {};
  }
  try {
    const agentDir = resolvePlayerOneCodingAgentDir();
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const cfg = loadConfig();
    const keys: Record<string, ResolvedProviderKey> = {};
    for (const provider of new Set(providers.map((entry) => normalizeProviderId(entry.id)))) {
      try {
        let profileId: string | undefined;
        const key = await resolveStoredProviderApiKey({
          provider,
          cfg,
          store,
          agentDir,
          onResolved: (id) => {
            profileId = id;
          },
        });
        if (key) {
          keys[provider] = { apiKey: key, profileId };
        }
      } catch (error) {
        log.warn(`credential resolution failed for ${provider}: ${String(error)}`);
      }
    }
    return keys;
  } catch {
    return {};
  }
}

/**
 * One account of a per-key router and its own key. An account whose key did not resolve this pass has none: it is not
 * asked, and keeps its last good list.
 */
export type AccountKey = { profileId: string; apiKey?: string };

/**
 * Every account of each per-key router with its own key, Player One AI plan accounts left out (their list would show
 * the plan's real model ids, as `resolveStoredProviderApiKey` says). Undefined when the store or config could not be
 * read at all: the pass then leaves every kept list as it is.
 */
async function realResolveAccountKeys(providers: ProviderRecord[]): Promise<Record<string, AccountKey[]> | undefined> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return {};
  }
  try {
    const agentDir = resolvePlayerOneCodingAgentDir();
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const cfg = loadConfig();
    const keys: Record<string, AccountKey[]> = {};
    for (const provider of new Set(providers.map((entry) => normalizeProviderId(entry.id)))) {
      const accounts: AccountKey[] = [];
      for (const profileId of accountsOfProvider(store, provider)) {
        try {
          // For no turn, as `resolveStoredProviderApiKey`: the key serves the shared listing alone (T-1207).
          const resolved = await runOutsideAnyTurn(() =>
            resolveApiKeyForProvider({ provider, cfg, store, agentDir, profileId, turnContext: OUTSIDE_ANY_TURN }),
          );
          accounts.push(resolved.apiKey ? { profileId, apiKey: resolved.apiKey } : { profileId }); // secret-scan-ok: a typed runtime value, not a literal
        } catch (error) {
          accounts.push({ profileId });
          log.warn(`credential resolution failed for ${profileId}: ${String(error)}`);
        }
      }
      keys[provider] = accounts;
    }
    return keys;
  } catch (error) {
    log.warn(`account keys for per-key routers could not be read: ${String(error)}`);
    return undefined;
  }
}

/** A provider's own accounts in the store, trial plan accounts left out (a paid plan's lists its own models). */
export function accountsOfProvider(store: AuthProfileStore, provider: string): string[] {
  return Object.entries(store.profiles)
    .filter(
      ([profileId, credential]) =>
        normalizeProviderId(credential.provider) === provider && discoversWithPlanKey(profileId),
    )
    .map(([profileId]) => profileId);
}

function accountBackoffKey(providerId: string, profileId: string): string {
  return `${providerId}\u0000${profileId}`;
}

/**
 * One pass over a per-key router: each account's `/v1/models` with its own key, kept per account, and the provider's
 * rows set to the union of the accounts' last good lists. Each account backs off and is reported on its own, so one
 * key's refusal never stops the others. An account that has gone from the store loses its list; one whose key did not
 * resolve keeps it and is not asked.
 */
async function discoverPerKeyRouter(params: {
  rec: ProviderRecord;
  discover: DiscoverFns;
  accounts: readonly AccountKey[];
  now: number;
}): Promise<{ ok: boolean; changed: boolean }> {
  const { rec, discover, accounts, now } = params;
  let listed = false;
  let failed = false;
  const writes: Array<Promise<void> | undefined> = [
    retainAccountModelLists(rec.id, new Set(accounts.map((account) => account.profileId))),
  ];
  for (const account of accounts) {
    if (!account.apiKey) {
      continue;
    }
    const backoffKey = accountBackoffKey(rec.id, account.profileId);
    if (isBackedOff(backoffKey, now)) {
      failed = true;
      continue;
    }
    let failure: ProviderDiscoveryFailure | undefined;
    try {
      const discovered = await discoverForProvider(rec, discover, account.apiKey, (reported) => {
        failure ??= reported;
      });
      if (discovered.models.length > 0 || !failure) {
        // An empty answer with no failure is a key whose plan lists nothing: kept, so it serves nothing.
        writes.push(
          recordAccountModelList(rec.id, account.profileId, {
            models: discovered.models,
            ...(discovered.rawModels ? { rawModels: discovered.rawModels } : {}),
            fetchedAt: now,
          }),
        );
        backoff.delete(backoffKey);
        listed = true;
        continue;
      }
      failed = true;
      recordDiscoveryFailure({
        providerId: rec.id,
        backoffKey,
        profileId: account.profileId,
        failure,
        credentialSent: discovered.credentialSent,
        now,
      });
    } catch (err) {
      failed = true;
      const detail = err instanceof Error ? err.message : String(err);
      recordDiscoveryFailure({
        providerId: rec.id,
        backoffKey,
        profileId: account.profileId,
        failure: { kind: "error", detail },
        credentialSent: false,
        now,
      });
      log.warn(`discovery failed for ${rec.id} (${account.profileId}): ${detail}`);
    }
  }
  await Promise.all(writes);
  const union = unionAccountModelLists(rec.id);
  const previous = cache.get(rec.id);
  if (!union) {
    cache.delete(rec.id);
    return { ok: !failed, changed: previous !== undefined };
  }
  // A pass that lands the same union is no catalogue change (main's rule for every discovered list).
  const changed = discoveredListChanged(previous, union.models, union.rawModels);
  cache.set(rec.id, { ...union, fetchedAt: now });
  noteListThere(rec.id);
  retainDiscoveredModelIds(
    rec.id,
    [...union.models, ...(union.rawModels ?? [])].map((model) => model.id),
  );
  return { ok: listed || !failed, changed };
}

/** The discovered models for a provider, or [] if none are cached yet. Sync. */
export function getDiscoveredModels(providerId: string): ModelDefinitionConfig[] {
  return cachedEntry(providerId)?.models ?? [];
}

/**
 * Whether the provider has a live list at all, empty or not: a per-key router whose every key lists nothing offers
 * nothing, rather than its catalogue rows.
 */
export function hasDiscoveredModelList(providerId: string): boolean {
  return cachedEntry(providerId) !== undefined;
}

export function hasEmptyDiscoveredModelList(providerId: string, baseUrl: string): boolean {
  return emptyLists.get(providerId) === baseUrl;
}

/**
 * The cached list, or for a per-key router not fetched since this process started, its accounts' last good lists
 * (kept across restarts), so a restart offers what the router last served rather than the catalogue's rows.
 */
function cachedEntry(providerId: string): CacheEntry | undefined {
  const hit = cache.get(providerId);
  if (hit) {
    return hit;
  }
  const kept = unionAccountModelLists(providerId);
  if (!kept) {
    return undefined;
  }
  cache.set(providerId, kept);
  return kept;
}

/**
 * The raw `/models` entries cached for a provider (for router enrichment hooks).
 * Falls back to synthesizing minimal entries from cached `ModelDefinitionConfig`
 * rows when a test-injected discoverer returned models directly.
 */
export function getDiscoveredRawModels(providerId: string): DiscoveredRouterModelRaw[] {
  const entry = cachedEntry(providerId);
  if (!entry) {
    return [];
  }
  if (entry.rawModels && entry.rawModels.length > 0) {
    return entry.rawModels;
  }
  return entry.models.map((model) => ({
    id: model.id,
    ...(model.name && model.name !== model.id ? { name: model.name } : {}),
    ...(model.api ? { api: model.api } : {}),
    ...(model.contextWindowKnown !== false && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokensKnown !== false && model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}), // secret-scan-ok: model output token limit field
    ...(model.input ? { input: model.input } : {}),
    ...(model.costUnknown !== true ? { cost: model.cost } : {}),
    reasoning: model.reasoning,
  }));
}

/**
 * Resolve ONE provider's api key from the canonical auth-profiles store, for the
 * `providers.discover` RPC (the Admin → Accounts confirm step). Plaintext,
 * OAuth and native vault refs all use the normal async profile resolver.
 */
export async function resolveProviderApiKeyFromAuthStore(providerId: string): Promise<string | undefined> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return undefined;
  }
  const agentDir = resolvePlayerOneCodingAgentDir();
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  return await resolveStoredProviderApiKey({
    provider: normalizeProviderId(providerId),
    cfg: loadConfig(),
    store,
    agentDir,
  });
}

/**
 * discovery=true, enabled providers worth discovering (fail-open to []). A
 * curated built-in is never one, whatever its stored flag says: the catalogue
 * is its model source (see isCuratedKnownProvider), and polling it would also
 * keep the refresh on the short retry window while its cache stays empty.
 */
function discoverableProviders(): ProviderRecord[] {
  try {
    return readProviders().filter(isDiscoverableProvider);
  } catch {
    return [];
  }
}

/**
 * Every model id in a provider's own live list, whatever spelling of the provider's id is asked. The rows in
 * `discovered-model-metadata.ts` are fewer: a model that reports its limits and its price itself needs none there.
 */
export function listLiveModelIds(provider: string): string[] {
  const wanted = normalizeProviderId(provider);
  return discoverableProviders()
    .filter((rec) => normalizeProviderId(rec.id) === wanted)
    .flatMap((rec) => getDiscoveredModels(rec.id).map((model) => model.id));
}

function isOllama(rec: ProviderRecord): boolean {
  return rec.api === "ollama" || rec.type === "ollama";
}

/** What one discovery fetch returned, and whether it carried a credential. */
type DiscoveryAttempt = {
  models: ModelDefinitionConfig[];
  rawModels?: DiscoveredRouterModelRaw[];
  credentialSent: boolean;
};

async function discoverForProvider(
  rec: ProviderRecord,
  discover: DiscoverFns,
  apiKey: string | undefined,
  onFailure: (failure: ProviderDiscoveryFailure) => void,
): Promise<DiscoveryAttempt> {
  if (isOllama(rec)) {
    // Local ollama is keyless (its discovery call takes no key).
    return { models: await discover.ollama(rec.baseUrl, { quiet: true, onFailure }), credentialSent: false };
  }
  if (!rec.baseUrl) {
    return { models: [], credentialSent: false };
  }
  const discoveryBaseUrl = providerDeclaresRouterDiscovery(rec)
    ? (normalizeCliProxyBaseUrl(rec.baseUrl) ?? rec.baseUrl)
    : rec.baseUrl;
  const known = getKnownProvider(rec.id);
  const fixedOrigin = known?.fixedOrigin === true;
  if (fixedOrigin) {
    const allowed = new Set(
      officialProviderEndpoints(known.id)
        .map((url) => fixedOriginUrlKey(url))
        .filter((entry): entry is string => entry !== undefined),
    );
    const candidateKey = fixedOriginUrlKey(discoveryBaseUrl.trim());
    if (!candidateKey || !allowed.has(candidateKey)) {
      onFailure({ kind: "error", detail: "unapproved fixed-origin discovery endpoint" });
      return { models: [], credentialSent: false };
    }
  }
  let rawModels: DiscoveredRouterModelRaw[] | undefined;
  const models = await discover.openaiCompat({
    baseUrl: discoveryBaseUrl,
    label: rec.id,
    apiKey,
    ...(fixedOrigin ? { redirect: "error" as const } : {}),
    onFailure,
    onRawModels: (parsed) => {
      rawModels = parsed;
    },
  });
  return {
    models,
    ...(rawModels ? { rawModels } : {}),
    credentialSent: Boolean(apiKey),
  };
}

/** What an adapter sync came to: whether it read, and whether it changed the accounts the pickers list. */
type AdapterSyncOutcome = { status: "ok" | "cached" | "failed"; accountsChanged: boolean };

function adapterSyncChangedAccounts(result: AdapterAccountsSyncResult): boolean {
  return result.added.length > 0 || result.updated.length > 0 || result.removed.length > 0 || result.unpinnedDefaultOff;
}

/**
 * Whether a fetched list differs from what the cache holds. A refresh that lands the same list is not a catalogue
 * change: calling it one reset the catalogue and made every open UI refetch at once, every five minutes (T-1207).
 * Order is not a change: CLIProxyAPI lists its models from a Go map, so the same list comes back reshuffled whenever
 * its registry changes (a quota cooldown, an account registering), and the catalogue sorts its rows anyway.
 */
function discoveredListChanged(
  previous: CacheEntry | undefined,
  models: ModelDefinitionConfig[],
  rawModels: DiscoveredRouterModelRaw[] | undefined,
): boolean {
  if (!previous) {
    return true;
  }
  return (
    listFingerprint(previous.models) !== listFingerprint(models) ||
    listFingerprint(previous.rawModels) !== listFingerprint(rawModels)
  );
}

/** One string per list that ignores the rows' order; undefined stays apart from an empty list. */
function listFingerprint(rows: readonly unknown[] | undefined): string {
  return rows === undefined ? "none" : JSON.stringify(rows.map((row) => JSON.stringify(row)).toSorted());
}

function isRouterAdapterProvider(rec: ProviderRecord): boolean {
  return (
    Boolean(getVirtualAccountAdapter(rec.type) ?? getVirtualAccountAdapter(rec.id)) ||
    providerReadsRouterManagement(rec)
  );
}

/** Sync virtual accounts (and auto-name if consented) through the generic VirtualAccountAdapter seam. Never throws. */
async function syncViaVirtualAccountAdapter(params: {
  providerId: string;
  force: boolean;
  now: number;
  readManagement?: (providerId: string, opts?: { force?: boolean }) => Promise<RouterManagementView | undefined>;
  autoName?: (providerId: string, view: RouterManagementView | undefined) => Promise<RouterManagementView | undefined>;
  syncDerived?: (providerId: string, view: RouterManagementView | undefined) => Promise<void>;
  /** Tests only: drive the production `syncAdapterAccounts` branch under vitest without injecting `readManagement`. */
  syncAdapter?: (providerId: string) => Promise<AdapterAccountsSyncResult | undefined>;
}): Promise<AdapterSyncOutcome> {
  const key = params.providerId.trim().toLowerCase();
  if (params.readManagement) {
    try {
      const view = params.force
        ? await params.readManagement(params.providerId, { force: true })
        : await params.readManagement(params.providerId);
      if (!view) {
        return { status: "failed", accountsChanged: false };
      }
      lastAdapterSyncAt.set(key, params.now);
      let namedView: RouterManagementView | undefined = view;
      if (params.autoName) {
        try {
          namedView = await params.autoName(params.providerId, view);
        } catch (err) {
          log.warn(
            `adapter auto-naming failed for ${params.providerId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (params.syncDerived) {
        try {
          await params.syncDerived(params.providerId, namedView);
        } catch (err) {
          log.warn(
            `adapter accounts sync failed for ${params.providerId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
        const { syncAdapterAccounts } = await import("../auth-profiles/adapter-sync.js");
        await syncAdapterAccounts({ provider: params.providerId, fallbackView: namedView });
      }
      // A caller's own read and sync say nothing about what they changed, so this path counts as a change.
      return { status: "ok", accountsChanged: true };
    } catch (err) {
      log.warn(
        `adapter management read failed for ${params.providerId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { status: "failed", accountsChanged: false };
    }
  }
  if (!params.force && isWithinAdapterSyncFloor(params.providerId, params.now)) {
    return { status: "cached", accountsChanged: false };
  }
  if (!params.syncAdapter && (process.env.VITEST || process.env.NODE_ENV === "test")) {
    return { status: "ok", accountsChanged: true };
  }
  try {
    const { syncAdapterAccounts } = await import("../auth-profiles/adapter-sync.js");
    const result = params.syncAdapter
      ? await params.syncAdapter(params.providerId)
      : await syncAdapterAccounts({ provider: params.providerId, clearSignedOutHolds: params.force });
    if (!result) {
      return { status: "failed", accountsChanged: false };
    }
    let accountsChanged = adapterSyncChangedAccounts(result);
    lastAdapterSyncAt.set(key, params.now);
    const { getAdapterSnapshots } = await import("./virtual-account-adapter.js");
    const snapshots = getAdapterSnapshots(params.providerId);
    if (snapshots && snapshots.length > 0) {
      const { autoNameAdapterAccountsAfterRead, unnamedSnapshotAccountRefs } =
        await import("../auth-profiles/adapter-naming.js");
      if (unnamedSnapshotAccountRefs(snapshots).length > 0) {
        const named = await autoNameAdapterAccountsAfterRead(params.providerId, undefined, undefined, snapshots);
        if (named.snapshots) {
          const renamed = await syncAdapterAccounts({
            provider: params.providerId,
            snapshots: named.snapshots,
            ...(named.listing ? { listing: named.listing } : {}),
          });
          accountsChanged ||= renamed !== undefined && adapterSyncChangedAccounts(renamed);
        }
      }
    }
    return { status: "ok", accountsChanged };
  } catch (err) {
    log.warn(
      `adapter accounts sync failed for ${params.providerId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { status: "failed", accountsChanged: false };
  }
}

/**
 * Refresh the discovery cache for all discoverable providers. One refresh at a
 * time (concurrent callers await the same promise). A provider that returns no
 * models (failure / empty) keeps its prior snapshot rather than being cleared.
 * Never throws. `opts` is for tests (inject discover fns + a provider list).
 */
export function refreshProviderDiscovery(opts?: {
  discover?: DiscoverFns;
  providers?: ProviderRecord[];
  resolveApiKeys?: () => Record<string, ResolvedProviderKey> | Promise<Record<string, ResolvedProviderKey>>;
  /** For a per-key router: every account's own key (tests inject it). */
  resolveAccountKeys?: () =>
    | Record<string, AccountKey[]>
    | undefined
    | Promise<Record<string, AccountKey[]> | undefined>;
  readManagement?: (providerId: string, opts?: { force?: boolean }) => Promise<RouterManagementView | undefined>;
  /** Bypass the 5-minute router management read floor via `forceRouterManagementRead` (keeps 401/403 holds). */
  forceManagementRead?: boolean;
  /** Keep any previous good router management view when a management read fails, without bypassing the 5-minute floor. */
  preserveManagementViewOnFailure?: boolean;
  /** Router accounts rework slice 6: automatic naming after a management read (tests inject it). */
  autoName?: (providerId: string, view: RouterManagementView | undefined) => Promise<RouterManagementView | undefined>;
  /** Router full integration S3: the derived-accounts sync after each management read (tests inject it). */
  syncDerived?: (providerId: string, view: RouterManagementView | undefined) => Promise<void>;
  /** Tests only: drive the production `syncAdapterAccounts` path without injecting `readManagement`. */
  syncAdapter?: (providerId: string) => Promise<AdapterAccountsSyncResult | undefined>;
  now?: number;
}): Promise<void> {
  if (refreshInFlight) {
    return refreshInFlight;
  }
  const discover = opts?.discover ?? realDiscover;
  const providers = opts?.providers ?? discoverableProviders();
  const stamp = opts?.now ?? Date.now();
  const forceManagementRead = opts?.forceManagementRead === true;
  const preserveManagementView = forceManagementRead || opts?.preserveManagementViewOnFailure === true;
  const outcomes = new Map<string, "ok" | "failed">();
  refreshInFlight = (async () => {
    // Resolve provider keys ONCE per refresh (one auth-store read), not per fetch.
    const perKey = providers.filter((rec) => providerListsModelsPerKey(rec));
    const shared = providers.filter((rec) => !perKey.includes(rec));
    const apiKeys = await (opts?.resolveApiKeys ? opts.resolveApiKeys() : realResolveApiKeys(shared));
    let accountKeys: Record<string, AccountKey[]> | undefined = {};
    if (perKey.length > 0) {
      try {
        accountKeys = await (opts?.resolveAccountKeys ? opts.resolveAccountKeys() : realResolveAccountKeys(perKey));
      } catch {
        accountKeys = undefined;
      }
    }
    let changed = false;
    // Which provider changed what, for the one log line a change gets: without it a rebuild's cause is a guess.
    const changedBy: string[] = [];
    const runForcedAdapterSync = async (rec: ProviderRecord): Promise<void> => {
      const sync = await syncViaVirtualAccountAdapter({
        providerId: rec.id,
        force: true,
        now: stamp,
        readManagement: opts?.readManagement,
        autoName: opts?.autoName,
        syncDerived: opts?.syncDerived,
        syncAdapter: opts?.syncAdapter,
      });
      if (sync.status === "ok") {
        outcomes.set(rec.id, "ok");
        changed ||= sync.accountsChanged;
        if (sync.accountsChanged) {
          changedBy.push(`provider=${rec.id} reason=accounts`);
        }
      } else if (sync.status === "cached") {
        outcomes.set(rec.id, "ok");
      } else {
        outcomes.set(rec.id, "failed");
      }
    };
    for (const rec of providers) {
      if (perKey.includes(rec)) {
        const accounts = accountKeys?.[normalizeProviderId(rec.id)];
        if (!accounts) {
          // The accounts could not be read this pass: every kept list stays as it is.
          outcomes.set(rec.id, "failed");
          continue;
        }
        const result = await discoverPerKeyRouter({ rec, discover, accounts, now: stamp });
        outcomes.set(rec.id, result.ok ? "ok" : "failed");
        changed ||= result.changed;
        continue;
      }
      const isAdapterConnection = isRouterAdapterProvider(rec);
      // A provider inside its back-off window is not asked at all. This is the
      // whole point of the back-off: skipping the fetch, not making it cheaper.
      // For a forced router sync, however, the management API uses a separate
      // management key and must not be blocked by client-key `/v1/models` backoff.
      if (isBackedOff(rec.id, stamp)) {
        if (forceManagementRead && isAdapterConnection) {
          await runForcedAdapterSync(rec);
        } else {
          outcomes.set(rec.id, "failed");
        }
        continue;
      }
      try {
        const resolved = apiKeys[normalizeProviderId(rec.id)];
        let failure: ProviderDiscoveryFailure | undefined;
        const discovered = await discoverForProvider(rec, discover, resolved?.apiKey, (reported) => {
          failure ??= reported;
        });
        const { credentialSent } = discovered;
        const adapter = getVirtualAccountAdapter(rec.type) ?? getVirtualAccountAdapter(rec.id);
        const models = adapter?.filterDiscoveredModels
          ? adapter.filterDiscoveredModels(discovered.models)
          : discovered.models;
        const rawModels =
          adapter?.filterDiscoveredModels && discovered.rawModels
            ? adapter.filterDiscoveredModels(discovered.rawModels)
            : discovered.rawModels;
        if (models.length > 0) {
          emptyLists.delete(rec.id);
          const listChanged = discoveredListChanged(cache.get(rec.id), models, rawModels);
          cache.set(rec.id, { models, ...(rawModels ? { rawModels } : {}), fetchedAt: stamp });
          noteListThere(rec.id);
          // A model the router stopped listing loses its recorded row now, not at the next registry pass (P1-4).
          retainDiscoveredModelIds(
            rec.id,
            [...models, ...(rawModels ?? [])].map((model) => model.id),
          );
          backoff.delete(rec.id);
          changed ||= listChanged;
          if (listChanged) {
            changedBy.push(`provider=${rec.id} reason=list`);
            if (isAdapterConnection) {
              rereadUntil.set(rec.id, stamp + REREAD_WINDOW_MS);
            }
          }
          if (isAdapterConnection) {
            const sync = await syncViaVirtualAccountAdapter({
              providerId: rec.id,
              force: forceManagementRead,
              now: stamp,
              readManagement: opts?.readManagement,
              autoName: opts?.autoName,
              syncDerived: opts?.syncDerived,
              syncAdapter: opts?.syncAdapter,
            });
            changed ||= sync.accountsChanged;
            if (sync.accountsChanged) {
              changedBy.push(`provider=${rec.id} reason=accounts`);
            }
            outcomes.set(rec.id, sync.status === "failed" && preserveManagementView ? "failed" : "ok");
          }
          if (isWaitingTrialRouter(rec.id) && waitingTrialRouterSink) {
            await Promise.resolve(rec.id)
              .then(waitingTrialRouterSink)
              .catch((err: unknown) => {
                log.warn(
                  `evt=plan_own_account_failed profile=${rec.id} error=${err instanceof Error ? err.message : String(err)}`,
                );
              });
          }
        } else if (failure) {
          recordDiscoveryFailure({
            providerId: rec.id,
            profileId: resolved?.profileId,
            failure,
            credentialSent,
            now: stamp,
          });
          if (forceManagementRead && isAdapterConnection) {
            await runForcedAdapterSync(rec);
          } else {
            outcomes.set(rec.id, "failed");
          }
        } else if (isAdapterConnection && preserveManagementView) {
          const sync = await syncViaVirtualAccountAdapter({
            providerId: rec.id,
            force: forceManagementRead,
            now: stamp,
            readManagement: opts?.readManagement,
            autoName: opts?.autoName,
            syncDerived: opts?.syncDerived,
            syncAdapter: opts?.syncAdapter,
          });
          if (sync.status === "ok") {
            outcomes.set(rec.id, "ok");
            changed ||= sync.accountsChanged;
            if (sync.accountsChanged) {
              changedBy.push(`provider=${rec.id} reason=accounts`);
            }
          } else if (sync.status === "cached") {
            outcomes.set(rec.id, "ok");
          } else {
            outcomes.set(rec.id, "failed");
          }
        } else {
          outcomes.set(rec.id, "failed");
        }
        const emptyUrl = !failure && models.length === 0 && !cache.has(rec.id) ? rec.baseUrl : undefined;
        if (emptyUrl && emptyLists.get(rec.id) !== emptyUrl) {
          emptyLists.set(rec.id, emptyUrl);
          changed = true;
          changedBy.push(`provider=${rec.id} reason=empty-list`);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        recordDiscoveryFailure({
          providerId: rec.id,
          profileId: apiKeys[normalizeProviderId(rec.id)]?.profileId,
          failure: { kind: "error", detail },
          // A thrown fetch is never an auth refusal, so what it carried decides nothing.
          credentialSent: false,
          now: stamp,
        });
        log.warn(`discovery failed for ${rec.id}: ${detail}`);
        if (forceManagementRead && isAdapterConnection) {
          await runForcedAdapterSync(rec);
        } else {
          outcomes.set(rec.id, "failed");
        }
      }
    }
    // The background read of one router is no refresh of the other providers, which keep their own five minutes.
    lastRefreshAt = opts?.preserveManagementViewOnFailure ? lastRefreshAt : stamp;
    // Invalidate the DISPLAY catalogue when discovery lands a changed list (or changed accounts). The
    // per-run dispatch registry rebuilds every call so it picks the cache up on
    // its own, but loadModelCatalog (models.list / the picker) memoises its
    // result -- so a models.list that ran while this cache was still cold (the
    // window right after a runtime restart, before the boot warm-up finishes)
    // would otherwise pin a discovery=true provider at 0 models until the next
    // unrelated flush. Resetting here lets the next models.list rebuild warm.
    // Lazy import breaks the model-catalog -> pi-model-discovery -> discovery-
    // cache require cycle. No thrash: refresh runs at most per REFRESH_TTL_MS.
    if (changed) {
      log.info(`discovery changed ${changedBy.join("; ")}`);
      try {
        const { resetModelCatalogCache } = await import("../model-catalog.runtime.js");
        resetModelCatalogCache();
      } catch {
        // best-effort: a failed invalidation just defers to the next flush.
      }
      // A discovery=true provider's live model list just landed -- tell connected
      // UIs to refetch so the new models appear without a page reload. The connect
      // already emitted once, but discovery is async and usually lands a beat
      // later (or after a cold-cache retry), so this is the follow-up that makes
      // custom OpenAI-compatible endpoints show their models live.
      emitCatalogChanged("discovery");
    }
  })();
  const done = refreshInFlight;
  passReadOutcomes.set(done, outcomes);
  void done.finally(() => {
    if (refreshInFlight === done) {
      refreshInFlight = null;
    }
  });
  return done;
}

/**
 * Wait up to `timeoutMs` for an already in-flight provider discovery refresh
 * to settle. Returns `true` when no refresh is running or it settled within
 * the budget, and `false` when it is still running after `timeoutMs`. Never
 * starts a refresh and never throws.
 */
export async function waitForProviderDiscoveryInFlight(timeoutMs: number): Promise<boolean> {
  const active = refreshInFlight;
  if (!active) {
    return true;
  }
  const boundedMs = Math.max(0, timeoutMs);
  if (boundedMs === 0) {
    return false;
  }
  try {
    return await withTimeout(
      () =>
        active.then(
          () => true,
          () => true,
        ),
      { timeoutMs: boundedMs, label: "provider discovery wait" },
    );
  } catch (err) {
    if (TimeoutError.is(err)) {
      return false;
    }
    return true;
  }
}

/** The longest a run waits for the first list of its own provider, and how often one provider is waited for. */
const LIST_WAIT_MS = 8_000;
const LIST_WAIT_EVERY_MS = 30_000;
const listWaits = new Map<string, { startedAt: number; ended: boolean; done: Promise<void> }>();
const listWaiters = new Map<string, Set<() => void>>();

function noteListThere(providerId: string): void {
  for (const wake of listWaiters.get(providerId) ?? []) {
    wake();
  }
  listWaiters.delete(providerId);
}

async function readListWithinWait(rec: ProviderRecord, startedAt: number): Promise<void> {
  let wake = () => {};
  const there = new Promise<void>((resolve) => {
    wake = resolve;
    listWaiters.set(rec.id, (listWaiters.get(rec.id) ?? new Set()).add(resolve));
  });
  const read = (async () => {
    // A pass under way may reach this provider; if it fails here, the read below is this wait's own.
    await refreshInFlight?.catch(() => {});
    const held = backoff.get(rec.id);
    if (held && !held.authRefused) {
      held.nextAttemptAt = 0;
    }
    if (!hasDiscoveredModelList(rec.id)) {
      await refreshProviderDiscovery({ providers: [rec], preserveManagementViewOnFailure: true, now: Date.now() });
    }
  })().catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LIST_WAIT_MS);
  });
  await Promise.race([there, read, limit]);
  clearTimeout(timer);
  listWaiters.get(rec.id)?.delete(wake);
  if (!hasDiscoveredModelList(rec.id)) {
    log.info(`model list wait over without a list: provider=${rec.id} waitedMs=${Date.now() - startedAt}`);
    return;
  }
  try {
    // The pass resets the remembered catalogue only at its end; what reads it after this wait needs the list in it.
    const { resetModelCatalogCache } = await import("../model-catalog.runtime.js");
    resetModelCatalogCache();
  } catch {
    // best-effort: the pass's own reset follows.
  }
}

/**
 * A run waits here, up to LIST_WAIT_MS, for its own provider's first list; without one Arc makes up the row. It ends
 * when THIS provider's list is cached, not when the whole pass is over. A back-off after a failure other than a
 * refused key (401/403) is lifted for this one read. One wait per provider per LIST_WAIT_EVERY_MS; a message that
 * arrives during it shares it. A stop ends the wait for its caller only.
 */
export async function waitForProviderList(providerId: string, opts?: { signal?: AbortSignal }): Promise<void> {
  const wanted = normalizeProviderId(providerId);
  const rec = discoverableProviders().find((p) => normalizeProviderId(p.id) === wanted);
  if (!rec || hasDiscoveredModelList(rec.id) || opts?.signal?.aborted) {
    return;
  }
  const now = Date.now();
  let wait = listWaits.get(rec.id);
  if (wait?.ended && now - wait.startedAt < LIST_WAIT_EVERY_MS) {
    return;
  }
  if (!wait || wait.ended) {
    const fresh = { startedAt: now, ended: false, done: Promise.resolve() };
    fresh.done = readListWithinWait(rec, now).finally(() => {
      fresh.ended = true;
    });
    wait = fresh;
    listWaits.set(rec.id, wait);
  }
  const stopped = new Promise<void>((resolve) =>
    opts?.signal?.addEventListener("abort", () => resolve(), { once: true }),
  );
  await Promise.race([wait.done, stopped]);
}

/**
 * Fire-and-forget refresh when the cache is stale (called from the per-run
 * registry build). Never blocks the dispatch hot path; errors are swallowed.
 */
export function maybeRefreshProviderDiscovery(now: number = Date.now()): void {
  if (refreshInFlight) {
    return;
  }
  // If any discoverable provider has no cached models yet (cold cache after a
  // restart, or a transient boot-time discovery failure), retry on the short
  // window so it self-heals quickly instead of being invisible for the full
  // TTL. Once everything is cached, the full TTL applies (no thrash). Fail-open
  // to the full TTL.
  let uncached = false;
  try {
    // A provider inside its back-off window does not count as uncached: it is
    // not going to be asked, so holding the whole refresh on the short window
    // for its sake would re-run the auth-store read and every OTHER provider's
    // fetch every thirty seconds for as long as the refusal lasts.
    uncached = discoverableProviders().some((p) => !hasDiscoveredModelList(p.id) && !isBackedOff(p.id, now));
  } catch {
    uncached = false;
  }
  const ttl = uncached ? UNCACHED_RETRY_MS : REFRESH_TTL_MS;
  if (lastRefreshAt !== 0 && now - lastRefreshAt < ttl) {
    return;
  }
  void refreshProviderDiscovery({ now }).catch(() => {});
}

/** Boot warm-up: kick an initial refresh in the background (no-op when there are
 *  no discoverable providers, e.g. curated-only instances). */
export function startProviderDiscovery(): void {
  const until = Date.now() + REREAD_WINDOW_MS;
  for (const rec of discoverableProviders().filter(isRouterAdapterProvider)) {
    rereadUntil.set(rec.id, until);
  }
  void refreshProviderDiscovery().catch(() => {});
}

/** Enabled discoverable providers paired with their current cached model count (sync, fail-open). */
export function listDiscoverableProviderSnapshots(): Array<{
  id: string;
  type: string;
  baseUrl?: string;
  enabled: boolean;
  discovery: boolean;
  discoveredModelCount: number;
}> {
  return discoverableProviders().map((rec) => ({
    id: rec.id,
    type: rec.type,
    ...(rec.baseUrl ? { baseUrl: rec.baseUrl } : {}),
    enabled: rec.enabled,
    discovery: rec.discovery,
    discoveredModelCount: getDiscoveredModels(rec.id).length,
  }));
}

/**
 * Clear non-auth (transient) backoff for targeted provider(s) and await a fresh
 * discovery pass restricted to those providers when `providerIds` is given.
 * Auth-refusal backoffs (401/403) are never cleared here so a wrong or missing
 * client key stays backed off until the operator updates the credential.
 * Never throws.
 */
export async function refreshProviderDiscoveryNow(opts?: {
  providerIds?: string[];
  /** Bypass the post-wait cached-models early return and the 5-minute router management read floor. */
  force?: boolean;
  discover?: DiscoverFns;
  providers?: ProviderRecord[];
  resolveApiKeys?: () => Record<string, ResolvedProviderKey> | Promise<Record<string, ResolvedProviderKey>>;
  readManagement?: (providerId: string, opts?: { force?: boolean }) => Promise<RouterManagementView | undefined>;
  autoName?: (providerId: string, view: RouterManagementView | undefined) => Promise<RouterManagementView | undefined>;
  syncDerived?: (providerId: string, view: RouterManagementView | undefined) => Promise<void>;
  syncAdapter?: (providerId: string) => Promise<AdapterAccountsSyncResult | undefined>;
  now?: number;
}): Promise<void> {
  const targets = opts?.providerIds?.map((id) => id.trim()).filter(Boolean);
  const clearTransientTargets = () => {
    if (targets && targets.length > 0) {
      for (const id of targets) {
        const entry = backoff.get(id);
        if (entry && !entry.authRefused) {
          backoff.delete(id);
        }
      }
    } else {
      for (const [id, entry] of backoff.entries()) {
        if (!entry.authRefused) {
          backoff.delete(id);
        }
      }
    }
  };

  try {
    const stamp = opts?.now ?? Date.now();
    clearTransientTargets();
    const allProviders = opts?.providers ?? discoverableProviders();
    const selectedProviders =
      targets && targets.length > 0 ? allProviders.filter((p) => targets.includes(p.id)) : allProviders;
    if (selectedProviders.length === 0) {
      return;
    }
    const allBlocked = () =>
      selectedProviders.every((p) => isBackedOff(p.id, stamp) && !(opts?.force && isRouterAdapterProvider(p)));
    if (allBlocked()) {
      return;
    }
    if (refreshInFlight) {
      await refreshInFlight.catch(() => {});
      if (!opts?.force && targets && targets.length > 0 && targets.every((id) => getDiscoveredModels(id).length > 0)) {
        return;
      }
      clearTransientTargets();
      if (allBlocked()) {
        return;
      }
    }
    const pass = refreshProviderDiscovery({
      discover: opts?.discover,
      providers: selectedProviders,
      resolveApiKeys: opts?.resolveApiKeys, // secret-scan-ok: forwards optional test key-resolver callback
      readManagement: opts?.readManagement,
      forceManagementRead: opts?.force,
      autoName: opts?.autoName,
      syncDerived: opts?.syncDerived,
      syncAdapter: opts?.syncAdapter,
      now: stamp,
    });
    await pass;
  } catch {
    // Fail-open: callers never crash on a discovery refresh fault.
  }
}

/**
 * Operator-triggered forced router sync returning whether this forced read actually succeeded (`"ok"`) or failed /
 * was held (`"failed"`, even if a prior good management view was preserved).
 */
export async function syncRouterProviderDiscoveryNow(
  providerId: string,
  opts?: Omit<NonNullable<Parameters<typeof refreshProviderDiscoveryNow>[0]>, "providerIds" | "force">,
): Promise<{ read: "ok" | "failed" }> {
  const id = providerId.trim();
  if (!id) {
    return { read: "failed" };
  }
  const stamp = opts?.now ?? Date.now();
  const clearTransient = () => {
    const entry = backoff.get(id);
    if (entry && !entry.authRefused) {
      backoff.delete(id);
    }
  };
  try {
    clearTransient();
    const allProviders = opts?.providers ?? discoverableProviders();
    const selectedProviders = allProviders.filter((p) => p.id === id);
    if (selectedProviders.length === 0) {
      return { read: "failed" };
    }
    // A router's management read uses a separate management key and must not be blocked by client-key discovery backoff.
    const allBlocked = () => selectedProviders.every((p) => isBackedOff(p.id, stamp) && !isRouterAdapterProvider(p));
    if (allBlocked()) {
      return { read: "failed" };
    }
    if (refreshInFlight) {
      await refreshInFlight.catch(() => {});
      clearTransient();
      if (allBlocked()) {
        return { read: "failed" };
      }
    }
    const pass = refreshProviderDiscovery({
      discover: opts?.discover,
      providers: selectedProviders,
      resolveApiKeys: opts?.resolveApiKeys, // secret-scan-ok: forwards optional test key-resolver callback
      readManagement: opts?.readManagement,
      forceManagementRead: true,
      autoName: opts?.autoName,
      syncDerived: opts?.syncDerived,
      syncAdapter: opts?.syncAdapter,
      now: stamp,
    });
    await pass;
    return { read: passReadOutcomes.get(pass)?.get(id) === "ok" ? "ok" : "failed" };
  } catch {
    return { read: "failed" };
  }
}

/**
 * Low-rate background router sync reusing the same discovery + naming + derived-accounts sync path as Refresh
 * (D-1130 off-by-default, never touches placement), while strictly respecting the 5-minute management read floor,
 * the 401/403 ban hold, single-flight dedupe, and last-good-view preservation on failed reads. Never throws.
 */
export async function syncRouterProviderBackground(
  providerId: string,
  opts?: Omit<NonNullable<Parameters<typeof refreshProviderDiscoveryNow>[0]>, "providerIds" | "force"> & {
    /** Test hook: override the 5-minute management read floor check. */
    isWithinFloor?: (providerId: string, now: number) => boolean;
  },
): Promise<{ read: "ok" | "failed" | "skipped" }> {
  const id = providerId.trim();
  if (!id) {
    return { read: "skipped" };
  }
  const stamp = opts?.now ?? Date.now();
  const checkWithinFloor = async (): Promise<boolean> => {
    if (opts?.isWithinFloor) {
      return opts.isWithinFloor(id, stamp);
    }
    return isWithinAdapterSyncFloor(id, stamp);
  };
  try {
    const allProviders = opts?.providers ?? discoverableProviders();
    const selectedProviders = allProviders.filter((p) => p.id === id);
    if (selectedProviders.length === 0) {
      return { read: "skipped" };
    }
    if (isBackedOff(id, stamp) || (await checkWithinFloor())) {
      return { read: "skipped" };
    }
    if (refreshInFlight) {
      await refreshInFlight.catch(() => {});
      if (isBackedOff(id, stamp) || (await checkWithinFloor())) {
        return { read: "skipped" };
      }
    }
    const pass = refreshProviderDiscovery({
      discover: opts?.discover,
      providers: selectedProviders,
      resolveApiKeys: opts?.resolveApiKeys, // secret-scan-ok: forwards optional test key-resolver callback
      readManagement: opts?.readManagement,
      forceManagementRead: false,
      preserveManagementViewOnFailure: true,
      autoName: opts?.autoName,
      syncDerived: opts?.syncDerived,
      syncAdapter: opts?.syncAdapter,
      now: stamp,
    });
    await pass;
    return { read: passReadOutcomes.get(pass)?.get(id) === "ok" ? "ok" : "failed" };
  } catch {
    return { read: "failed" };
  }
}

/** Test hook: clear the cache + refresh state. */
export function resetDiscoveryCacheForTests(): void {
  cache.clear();
  emptyLists.clear();
  backoff.clear();
  lastAdapterSyncAt.clear();
  rereadUntil.clear();
  listWaits.clear();
  listWaiters.clear();
  refreshInFlight = null;
  lastRefreshAt = 0;
  clearAdapterSnapshotsForTests();
  resetAccountModelListsForTests();
}
