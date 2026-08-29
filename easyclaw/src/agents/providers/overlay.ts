import type { OpenClawConfig } from "../../config/config.js";
import { providersStoreRevision, readProviders } from "./store.js";

/**
 * Merge the providers-store CONNECTIONS into a resolved config's
 * `models.providers`, so the ~30 readers that read `cfg.models.providers` see
 * store-backed connections WITHOUT being repointed. Applied at config
 * resolution (config/io.ts loadConfig).
 *
 * Transition-safe + behaviour-neutral: CONFIG WINS. A provider the config
 * already defines is left untouched; the overlay only ADDS providers the config
 * lacks. So the overlay is a no-op for a provider still written in
 * openclaw.json, and supplies the connection for one that is not (a tenant the
 * retired connection scrub already cleaned, or a provider connected through the
 * RPC, which writes the store only).
 * Only CONNECTION is added (baseUrl / api / non-secret meta), plus an empty
 * models[] for reader shape-compatibility (curated/discovered MODELS come from
 * the gateway registry/catalogue, never persisted here); never credentials.
 *
 * Memoised by (config object identity + store revision): the config cache hands
 * back the same object, so a cache hit is a WeakMap lookup; a store mutation
 * bumps the revision and forces one re-merge. Fail-open: any error returns the
 * input config unchanged so a config read can never break on store trouble.
 */

type ProvidersMap = NonNullable<NonNullable<OpenClawConfig["models"]>["providers"]>;
type ProviderConfig = ProvidersMap[string];

const overlayMemo = new WeakMap<OpenClawConfig, { revision: number; merged: OpenClawConfig }>();

export function applyProvidersOverlay(cfg: OpenClawConfig): OpenClawConfig {
  try {
    const providers = readProviders();
    const revision = providersStoreRevision();
    const memo = overlayMemo.get(cfg);
    if (memo && memo.revision === revision) {
      return memo.merged;
    }
    if (providers.length === 0) {
      overlayMemo.set(cfg, { revision, merged: cfg });
      return cfg;
    }

    const existing: ProvidersMap = cfg.models?.providers ?? {};
    const mergedProviders: ProvidersMap = { ...existing };
    let changed = false;
    for (const provider of providers) {
      if (!provider.enabled || mergedProviders[provider.id]) {
        // disabled, or the config already defines it (config wins in transition)
        continue;
      }
      mergedProviders[provider.id] = {
        ...provider.meta,
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(provider.api ? { api: provider.api } : {}),
        // Empty models[] is REQUIRED for reader shape-compatibility: every
        // config provider block has always carried a models array (the retired
        // curated scrub left `models: []`), and readers like
        // models-config.providers.ts do `provider.models.map(...)` unguarded.
        // The actual curated/discovered models come from the catalogue/registry,
        // never persisted here -- but the array must exist or those readers
        // throw on a store-only provider.
        models: [],
      } as ProviderConfig;
      changed = true;
    }

    const merged: OpenClawConfig = changed
      ? { ...cfg, models: { ...cfg.models, providers: mergedProviders } }
      : cfg;
    overlayMemo.set(cfg, { revision, merged });
    return merged;
  } catch {
    // Fail-open: never break a config read over provider-store trouble.
    return cfg;
  }
}
