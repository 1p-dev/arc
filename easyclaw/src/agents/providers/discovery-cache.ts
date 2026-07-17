import { loadConfig, type OpenClawConfig } from "../../config/config.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveOpenClawAgentDir } from "../agent-paths.js";
import {
  ensureAuthProfileStore,
  resolveAuthProfileOrder,
  type AuthProfileStore,
} from "../auth-profiles.js";
import { hasVaultCutoverForProvider, resolveApiKeyForProvider } from "../model-auth.js";
import { normalizeProviderId } from "../model-selection.js";
import {
  discoverOllamaModels,
  discoverOpenAICompatibleLocalModels,
} from "../models-config.providers.discovery.js";
import { emitCatalogChanged } from "./events.js";
import { type ProviderRecord, readProviders } from "./store.js";

const log = createSubsystemLogger("providers-discovery");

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

interface CacheEntry {
  models: ModelDefinitionConfig[];
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();
let refreshInFlight: Promise<void> | null = null;
let lastRefreshAt = 0;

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
 *  Fail-open to {} (keyless discovery) on any error. */
export async function resolveStoredProviderApiKey(params: {
  provider: string;
  cfg: OpenClawConfig;
  store: AuthProfileStore;
  agentDir: string;
}): Promise<string | undefined> {
  const order = resolveAuthProfileOrder({
    cfg: params.cfg,
    store: params.store,
    provider: params.provider,
  });
  let lastError: unknown;
  for (const profileId of order) {
    try {
      const resolved = await resolveApiKeyForProvider({
        provider: params.provider,
        cfg: params.cfg,
        store: params.store,
        agentDir: params.agentDir,
        profileId,
      });
      if (resolved.apiKey) return resolved.apiKey;
    } catch (error) {
      lastError = error;
    }
  }
  if (hasVaultCutoverForProvider(params.store, params.provider)) {
    throw (
      lastError ??
      new Error(`Vault-backed credentials for provider "${params.provider}" are unavailable.`)
    );
  }
  return undefined;
}

async function realResolveApiKeys(providers: ProviderRecord[]): Promise<Record<string, string>> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return {};
  }
  try {
    const agentDir = resolveOpenClawAgentDir();
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const cfg = loadConfig();
    const keys: Record<string, string> = {};
    for (const provider of new Set(providers.map((entry) => normalizeProviderId(entry.id)))) {
      try {
        const key = await resolveStoredProviderApiKey({ provider, cfg, store, agentDir });
        if (key) keys[provider] = key;
      } catch (error) {
        log.warn(`credential resolution failed for ${provider}: ${String(error)}`);
      }
    }
    return keys;
  } catch {
    return {};
  }
}

/** The discovered models for a provider, or [] if none are cached yet. Sync. */
export function getDiscoveredModels(providerId: string): ModelDefinitionConfig[] {
  return cache.get(providerId)?.models ?? [];
}

/**
 * Resolve ONE provider's api key from the canonical auth-profiles store, for the
 * `providers.discover` RPC (the Settings -> Providers confirm step). Plaintext,
 * OAuth and native vault refs all use the normal async profile resolver.
 */
export async function resolveProviderApiKeyFromAuthStore(
  providerId: string,
): Promise<string | undefined> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return undefined;
  const agentDir = resolveOpenClawAgentDir();
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  return await resolveStoredProviderApiKey({
    provider: normalizeProviderId(providerId),
    cfg: loadConfig(),
    store,
    agentDir,
  });
}

/** discovery=true, enabled providers worth discovering (fail-open to []). */
function discoverableProviders(): ProviderRecord[] {
  try {
    return readProviders().filter((p) => p.discovery && p.enabled && Boolean(p.baseUrl));
  } catch {
    return [];
  }
}

function isOllama(rec: ProviderRecord): boolean {
  return rec.api === "ollama" || rec.type === "ollama";
}

async function discoverForProvider(
  rec: ProviderRecord,
  discover: DiscoverFns,
  apiKey?: string,
): Promise<ModelDefinitionConfig[]> {
  if (isOllama(rec)) {
    // Local ollama is keyless (its discovery call takes no key).
    return discover.ollama(rec.baseUrl, { quiet: true });
  }
  if (!rec.baseUrl) {
    return [];
  }
  return discover.openaiCompat({ baseUrl: rec.baseUrl, label: rec.id, apiKey });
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
  resolveApiKeys?: () => Record<string, string> | Promise<Record<string, string>>;
  now?: number;
}): Promise<void> {
  if (refreshInFlight) {
    return refreshInFlight;
  }
  const discover = opts?.discover ?? realDiscover;
  const providers = opts?.providers ?? discoverableProviders();
  const stamp = opts?.now ?? Date.now();
  refreshInFlight = (async () => {
    // Resolve provider keys ONCE per refresh (one auth-store read), not per fetch.
    const apiKeys = await (opts?.resolveApiKeys
      ? opts.resolveApiKeys()
      : realResolveApiKeys(providers));
    let changed = false;
    for (const rec of providers) {
      try {
        const apiKey = apiKeys[normalizeProviderId(rec.id)];
        const models = await discoverForProvider(rec, discover, apiKey);
        if (models.length > 0) {
          cache.set(rec.id, { models, fetchedAt: stamp });
          changed = true;
        }
      } catch (err) {
        log.warn(
          `discovery failed for ${rec.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    lastRefreshAt = stamp;
    // Invalidate the DISPLAY catalogue when discovery lands new models. The
    // per-run dispatch registry rebuilds every call so it picks the cache up on
    // its own, but loadModelCatalog (models.list / the picker) memoises its
    // result -- so a models.list that ran while this cache was still cold (the
    // window right after a gateway restart, before the boot warm-up finishes)
    // would otherwise pin a discovery=true provider at 0 models until the next
    // unrelated flush. Resetting here lets the next models.list rebuild warm.
    // Lazy import breaks the model-catalog -> pi-model-discovery -> discovery-
    // cache require cycle. No thrash: refresh runs at most per REFRESH_TTL_MS.
    if (changed) {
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
  void done.finally(() => {
    if (refreshInFlight === done) {
      refreshInFlight = null;
    }
  });
  return done;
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
    uncached = discoverableProviders().some((p) => getDiscoveredModels(p.id).length === 0);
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
  void refreshProviderDiscovery().catch(() => {});
}

/** Test hook: clear the cache + refresh state. */
export function resetDiscoveryCacheForTests(): void {
  cache.clear();
  refreshInFlight = null;
  lastRefreshAt = 0;
}
