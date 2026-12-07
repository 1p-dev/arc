import type {
  EnrichedRouterModel,
  ProviderEnrichDiscoveredModelsContext,
  RouterModelMapConfig,
  RouterModelMapEntry,
} from "player-one/plugin-sdk/router-provider";
import {
  enrichRouterDiscoveredModels,
  loadRouterOperatorModelMap,
  parseRouterModelMapConfig,
  parseRouterOperatorModelMap,
  parseRouterPluginConfig,
  splitCanonicalRef,
  type RouterCatalogueLookup,
  type RouterCostModeInput,
  type RouterInstanceConfig,
  type RouterOperatorModelMap,
  type RouterPluginConfig,
} from "player-one/plugin-sdk/router-model-map";
import defaultModelMapJson from "../model-map.json" with { type: "json" };
import { exportCliProxyModelAliases } from "./router-model-map.js";

// The enrichment engine is shared (`player-one/plugin-sdk/router-model-map`); CLIProxyAPI adds its bundled
// `model-map.json` and keeps its own names for the shared types and parsers.
export type CliProxyCostModeInput = RouterCostModeInput;
export type CliProxyInstanceConfig = RouterInstanceConfig;
export type CliProxyPluginConfig = RouterPluginConfig;
export type CliProxyOperatorModelMap = RouterOperatorModelMap;
export const parseCliProxyOperatorModelMap = parseRouterOperatorModelMap;
export const loadCliProxyOperatorModelMap = loadRouterOperatorModelMap;
export const parseCliProxyPluginConfig = parseRouterPluginConfig;

const BUNDLED_DEFAULT_MODEL_MAP: RouterModelMapConfig = parseRouterModelMapConfig(defaultModelMapJson) ?? {
  version: 1,
  entries: [],
};

export function getBundledCliProxyModelMap(): RouterModelMapConfig {
  return BUNDLED_DEFAULT_MODEL_MAP;
}

/**
 * Enriches raw `/v1/models` entries discovered from a CLIProxyAPI instance with the shared engine, the bundled
 * `model-map.json`, any operator override in `$PLAYER_ONE_STATE_DIR/router-model-maps/<providerId>.json`, optional
 * instance config posture, and live wire-capability fallback.
 */
export function enrichCliProxyDiscoveredModels(
  ctx: ProviderEnrichDiscoveredModelsContext,
  opts?: {
    pluginConfig?: CliProxyPluginConfig;
    defaultMap?: RouterModelMapConfig;
    operatorMap?: CliProxyOperatorModelMap;
    catalogLookup?: RouterCatalogueLookup;
    stateDir?: string;
  },
): EnrichedRouterModel[] {
  return enrichRouterDiscoveredModels(ctx, { ...opts, defaultMap: opts?.defaultMap ?? BUNDLED_DEFAULT_MODEL_MAP });
}

/**
 * Reverse CLIProxyAPI `oauth-model-alias` YAML generator built on Step 1's
 * `exportCliProxyModelAliases`. Aligns custom or vendor-specific router ids to
 * Arc's canonical model ids in one copy-pasteable config block.
 */
export function generateCliProxyModelAliasesYaml(params: {
  entries?: readonly Pick<RouterModelMapEntry, "routerId" | "canonical">[];
  enrichedModels?: readonly Pick<EnrichedRouterModel, "id" | "canonicalRef">[];
  includeIdentity?: boolean;
}): string {
  const includeIdentity = params.includeIdentity === true;
  const collected: Array<{ routerId: string; canonical: string }> = [];
  const seen = new Set<string>();

  const add = (routerId: string, canonical: string | undefined) => {
    const trimmedId = routerId.trim();
    const trimmedCanonical = canonical?.trim();
    if (!trimmedId || !trimmedCanonical) {
      return;
    }
    const parsed = splitCanonicalRef(trimmedCanonical);
    if (!parsed) {
      return;
    }
    if (!includeIdentity && trimmedId.toLowerCase() === parsed.modelId.toLowerCase()) {
      return;
    }
    const dedupeKey = `${parsed.provider}::${trimmedId.toLowerCase()}::${parsed.modelId.toLowerCase()}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    collected.push({ routerId: trimmedId, canonical: `${parsed.provider}/${parsed.modelId}` });
  };

  for (const entry of params.entries ?? []) {
    add(entry.routerId, entry.canonical);
  }
  for (const model of params.enrichedModels ?? []) {
    add(model.id, model.canonicalRef);
  }

  return exportCliProxyModelAliases(collected);
}
