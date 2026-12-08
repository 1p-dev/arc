import { withoutPlanModelsMeta } from "../../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { DECISIONS_META_KEYS } from "../../judge/decisions-endpoints.js";
import { AMAZON_BEDROCK_PROVIDER_ID } from "../amazon-bedrock-region.js";
import {
  bundledProviderDeclaresRouterDiscovery,
  bundledProviderDeclaresRouterWireBaseUrls,
} from "./router-discovery-bundled.js";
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
 * 1p.json, and supplies the connection for one that is not (a tenant the
 * retired connection scrub already cleaned, or a provider connected through the
 * RPC, which writes the store only).
 * Only CONNECTION is added (baseUrl / api / non-secret meta), plus an empty
 * models[] for reader shape-compatibility (curated/discovered MODELS come from
 * the runtime registry/catalogue, never persisted here); never credentials.
 *
 * Memoised by (config object identity + store revision): the config cache hands
 * back the same object, so a cache hit is a WeakMap lookup; a store mutation
 * bumps the revision and forces one re-merge. Fail-open: any error returns the
 * input config unchanged so a config read can never break on store trouble.
 */

type ProvidersMap = NonNullable<NonNullable<PlayerOneConfig["models"]>["providers"]>;
type ProviderConfig = ProvidersMap[string];

/**
 * A connection's non-secret meta, as the overlay spreads it. A decisions
 * endpoint's model list, wire and rank are the judge's
 * (judge/decisions-endpoints.ts), never config keys, and a Player One AI
 * plan's real model is the gateway's (canon/player-one-plans.ts). For Amazon Bedrock the
 * endpoint keys (`baseUrl`, `api`, `endpoint`) are dropped: only the checked
 * top-level fields may name where its key is sent (bedrock-connection.ts).
 */
function overlayMeta(id: string, rawMeta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  // A Player One AI plan's real model is the gateway's alone: never in the config any reader may print.
  const meta = withoutPlanModelsMeta(rawMeta);
  if (meta && DECISIONS_META_KEYS.some((key) => key in meta)) {
    const rest = Object.fromEntries(
      Object.entries(meta).filter(([key]) => !(DECISIONS_META_KEYS as readonly string[]).includes(key)),
    );
    return overlayMeta(id, rest);
  }
  if (!meta || id !== AMAZON_BEDROCK_PROVIDER_ID) {
    return meta;
  }
  const { baseUrl: _baseUrl, api: _api, endpoint: _endpoint, ...rest } = meta;
  return rest;
}

const overlayMemo = new WeakMap<PlayerOneConfig, { revision: number; merged: PlayerOneConfig }>();

export function applyProvidersOverlay(cfg: PlayerOneConfig): PlayerOneConfig {
  try {
    const providers = readProviders();
    const revision = providersStoreRevision();
    // revision === 0 means the store is not open yet (re-entrant call while
    // open() is migrating, or open failed): never cache a no-providers result
    // in overlayMemo.
    if (revision === 0) {
      return cfg;
    }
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
      if (!provider.enabled) {
        continue;
      }
      const configured = mergedProviders[provider.id];
      if (configured) {
        // Config wins in transition, except where the store's endpoint owns
        // where the connection's bound key goes: Amazon Bedrock's region
        // (CLI onboarding writes us-east-1) and routers whose address moves in
        // providers.db while legacy config blocks lag behind (a router is what its
        // manifest says maps its live list, never a provider id).
        const storeEndpointWins =
          provider.id === AMAZON_BEDROCK_PROVIDER_ID ||
          bundledProviderDeclaresRouterDiscovery(provider) ||
          bundledProviderDeclaresRouterWireBaseUrls(provider);
        if (storeEndpointWins && provider.baseUrl && configured.baseUrl !== provider.baseUrl) {
          mergedProviders[provider.id] = {
            ...configured,
            baseUrl: provider.baseUrl,
            ...(provider.api ? { api: provider.api } : {}),
          } as ProviderConfig;
          changed = true;
        }
        continue;
      }
      mergedProviders[provider.id] = {
        ...overlayMeta(provider.id, provider.meta),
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

    const merged: PlayerOneConfig = changed ? { ...cfg, models: { ...cfg.models, providers: mergedProviders } } : cfg;
    overlayMemo.set(cfg, { revision, merged });
    return merged;
  } catch {
    // Fail-open: never break a config read over provider-store trouble.
    return cfg;
  }
}
