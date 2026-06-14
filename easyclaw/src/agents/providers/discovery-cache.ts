import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  discoverOllamaModels,
  discoverOpenAICompatibleLocalModels,
} from "../models-config.providers.discovery.js";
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
 * v1 discovers WITHOUT an auth key (covers local ollama and open endpoints). A
 * follow-up can resolve each provider's key from auth-profiles and pass it to
 * the openai-compatible /models fetch so auth-required self-hosted endpoints also
 * discover; until then those return no models and the operator reconnects.
 */

/** How long a snapshot stays fresh before a background refresh is triggered. */
const REFRESH_TTL_MS = 5 * 60_000;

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

/** The discovered models for a provider, or [] if none are cached yet. Sync. */
export function getDiscoveredModels(providerId: string): ModelDefinitionConfig[] {
  return cache.get(providerId)?.models ?? [];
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
): Promise<ModelDefinitionConfig[]> {
  if (isOllama(rec)) {
    return discover.ollama(rec.baseUrl, { quiet: true });
  }
  if (!rec.baseUrl) {
    return [];
  }
  return discover.openaiCompat({ baseUrl: rec.baseUrl, label: rec.id });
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
  now?: number;
}): Promise<void> {
  if (refreshInFlight) {
    return refreshInFlight;
  }
  const discover = opts?.discover ?? realDiscover;
  const providers = opts?.providers ?? discoverableProviders();
  const stamp = opts?.now ?? Date.now();
  refreshInFlight = (async () => {
    for (const rec of providers) {
      try {
        const models = await discoverForProvider(rec, discover);
        if (models.length > 0) {
          cache.set(rec.id, { models, fetchedAt: stamp });
        }
      } catch (err) {
        log.warn(
          `discovery failed for ${rec.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    lastRefreshAt = stamp;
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
  if (lastRefreshAt !== 0 && now - lastRefreshAt < REFRESH_TTL_MS) {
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
