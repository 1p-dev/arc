// Unified flush for every in-process cache that can make the runtime serve a
// stale view of models or providers: auth-profile snapshots, the model
// catalog, provider runtime hooks, the plugin manifest registry, model
// pricing, the per-provider model caches, and the custom-connection image
// model discovery cache.
//
// Why this exists: after a token refresh, a catalogue edit, or a provider
// add/remove, the on-disk truth changes but these in-memory caches keep
// serving the old view until the runtime restarts. A full restart re-execs
// the process (warm-up, dropped in-flight work). This flush clears the same
// state a restart would, in-process, with no re-exec. It is wired to a
// SIGUSR2 handler (see cli/gateway-cli/run-loop.ts) so the plugin can trigger
// it via `process.kill(pid, "SIGUSR2")` instead of the heavy SIGUSR1 restart,
// and is also surfaced as a runtime RPC + agent tool by the plugin.
//
// These are the GATEWAY-PROCESS caches only. The plugin's own on-disk curated
// catalogue cache and the UI's snapshot caches are flushed by their own layers
// alongside this (see plugin player-one-models cache + UI invalidateProvider*).

import { clearGatewayModelPricingCache } from "../gateway/model-pricing-cache.js";
import { clearImageModelDiscoveryCache } from "../image-generation/openai-compatible-provider.js";
import { clearPluginManifestRegistryCache } from "../plugins/manifest-registry.js";
import { clearProviderRuntimeHookCache } from "../plugins/provider-runtime.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/store.js";
import { clearCliCredentialCaches } from "./cli-credentials.js";
import { resetModelCatalogCache } from "./model-catalog.js";
import { pruneDiscoveredRowsToLiveRouters } from "./providers/discoverable-routers.js";
import { emitCatalogChanged } from "./providers/events.js";
import { seedProvidersStoreAfterRecovery } from "./providers/migrate.js";
import { resetProvidersStoreFailure } from "./providers/store.js";

export type ModelProviderCacheFlushResult = {
  cleared: string[];
  failed: { cache: string; error: string }[];
};

/**
 * Clear every in-process model/provider cache. Each clear is independent: one
 * failing never blocks the rest, and the result reports exactly what was
 * cleared and what threw. Returns the outcome so callers (RPC/tool) can report
 * it back to the operator.
 */
export function flushModelProviderCaches(): ModelProviderCacheFlushResult {
  const cleared: string[] = [];
  const failed: { cache: string; error: string }[] = [];

  const run = (cache: string, fn: () => void) => {
    try {
      fn();
      cleared.push(cache);
    } catch (err) {
      failed.push({ cache, error: err instanceof Error ? err.message : String(err) });
    }
  };

  run("auth-profile-snapshots", clearRuntimeAuthProfileStoreSnapshots);
  run("cli-credentials", clearCliCredentialCaches);
  run("model-catalog", resetModelCatalogCache);
  run("provider-runtime-hooks", clearProviderRuntimeHookCache);
  run("plugin-manifest-registry", clearPluginManifestRegistryCache);
  run("model-pricing", clearGatewayModelPricingCache);
  run("image-model-discovery", clearImageModelDiscoveryCache);
  // Not a cache: the providers store's fail-open latch (#561). One failed open
  // -- a lock held for a second, a disk that recovered -- otherwise served
  // provider data from 1p.json for the life of the process, because
  // `open()` returns early on the latch and nothing cleared it. Clearing it
  // here is the providers half of what `flushRouterCaches` already does for
  // routing, and it belongs in this list by this file's own definition: a
  // latched-off store is the most complete way the runtime can serve a stale
  // view of providers. The next read re-opens; nothing is opened eagerly.
  run("providers-store-open", () => {
    resetProvidersStoreFailure();
    // #585: clearing the latch reopens the store; if boot's seed never ran
    // because the open failed then, the reopened store is empty and nothing
    // else would fill it before the next restart.
    seedProvidersStoreAfterRecovery();
  });
  // Router rows recorded by the last discovery pass, for routing: a router no longer discoverable keeps none (#758).
  // After the store's latch is reset above, so it reads the store and not a latched-off view.
  run("discovered-router-rows", pruneDiscoveredRowsToLiveRouters);

  // The model/provider lists the UI pickers read just changed -- tell connected
  // clients to refetch without a page reload. Covers the models.flushCaches RPC +
  // agent tool (SIGUSR2) and any other flush caller; the config.patch / hot-reload
  // callers also broadcast config.changed themselves, but a duplicate is harmless
  // (the client dedups the refetch).
  emitCatalogChanged("flush");

  return { cleared, failed };
}
