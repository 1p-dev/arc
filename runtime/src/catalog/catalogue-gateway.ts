// The gateway's half of the model catalogue refresh: start the refresher, and
// reload what depends on the catalogue when a refresh changes it.
//
// On a catalogue-changed event, once per event (none of these can scope to a
// provider, so each reloads everything, once):
//   - flushModelProviderCaches(): the flush the SIGUSR2 handler and
//     `oc_flush_model_caches` run. It drops the model catalogue and every other
//     model/provider cache, and tells connected pickers to refetch.
//   - flushRouterCaches() + primeRouterCatalog(config): the router re-primes
//     against the new catalogue; a changed catalogue signature runs the
//     superseded-model migration of the routing store's chains.
//   - checkAndFixModelRouting(): config pins in 1p.json (and the keys of
//     the model allowlists) move to their successors, as they do at boot.
//   - runNewModelsCheck(): one bell notice naming the models the change
//     brought to an account used automatically (gateway/new-models-notice.ts).
// A chat's own pinned model moves when its next turn reads it, as always.

import { flushModelProviderCaches } from "../agents/model-provider-cache.js";
import { flushRouterCaches, primeRouterCatalog } from "../agents/routing/router.js";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { PLAYER_ONE_TRIAL_PROVIDER_ID } from "../canon/player-one-plans.js";
import { loadConfig } from "../config/config.js";
import { runNewModelsCheck } from "../gateway/new-models-notice.js";
import { currentCatalogue } from "./catalogue-holder.js";
import { type ModelCatalogueChange, type RefreshLog, startModelCatalogueRefreshOnce } from "./catalogue-refresh.js";
import { checkAndFixModelRouting } from "./model-routing-check.js";

/** Reloads everything that reads the catalogue, after a refresh changed it. */
export function reloadAfterModelCatalogueChange(change: ModelCatalogueChange, log: RefreshLog): void {
  const flushed = flushModelProviderCaches();
  // Keep the prior primed catalogue live while `primeRouterCatalog` rebuilds
  // off-tick below, so concurrent turns never see a transient empty prime.
  flushRouterCaches({ keepPrimedCatalog: true });
  if (flushed.failed.length > 0) {
    log.warn(
      `[model-catalogue] revision ${change.revision}: cache flush failed for ${flushed.failed.map((f) => f.cache).join(", ")}`,
    );
  }
  void (async () => {
    try {
      await primeRouterCatalog(loadConfig());
      await checkAndFixModelRouting({ stateDir: resolvePlayerOneStateDir(), logger: log, apply: true });
      // New models on an account used automatically: one notice for this change (it never throws).
      await runNewModelsCheck();
    } catch (err) {
      log.warn(
        `[model-catalogue] revision ${change.revision}: reload after the change failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })();
}

/** Starts the gateway's catalogue refresh, once per process. Never blocks: the first check runs on a later tick. */
export function startGatewayModelCatalogueRefresh(log: RefreshLog): void {
  startModelCatalogueRefreshOnce(log, (change) => reloadAfterModelCatalogueChange(change, log));
}

/**
 * Reloads everything that reads the catalogue after a Player One AI plan's model changed: the plan row is Player One
 * Trial's one row (agents/providers/player-one-plan-models.ts), so it is a change of that provider's rows, at the same
 * revision.
 */
export function reloadAfterPlayerOnePlanModelChange(log: RefreshLog): void {
  const revision = currentCatalogue().revision;
  reloadAfterModelCatalogueChange(
    { revision, previousRevision: revision, providers: [PLAYER_ONE_TRIAL_PROVIDER_ID] },
    log,
  );
}
