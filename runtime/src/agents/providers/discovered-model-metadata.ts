import {
  curatedCanonicalRef,
  curatedRowIdForSpelling,
  isCuratedModel,
  isCuratedProvider,
} from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeProviderId } from "../provider-id.js";
import { playerOnePlanCanonicalRef } from "./player-one-plan-models.js";
import { splitCanonicalRef } from "./router-model-map.js";
import type {
  EnrichedRouterModel,
  RouterCapabilityReport,
  RouterCostMode,
  RouterModelBilling,
  RouterModelMappingStatus,
} from "./router-provider.types.js";

/** Runtime-side metadata recorded for discovered or synthesized models in the single ModelRegistry path. */
export type DiscoveredModelMetadata = {
  canonicalRef?: string;
  mappingStatus?: RouterModelMappingStatus;
  contextWindowKnown?: boolean;
  maxTokensKnown?: boolean;
  costUnknown?: boolean;
  costMode?: RouterCostMode;
  billing?: RouterModelBilling;
  pinnedEffort?: string;
  effortCeiling?: EnrichedRouterModel["effortCeiling"];
  variant?: EnrichedRouterModel["variant"];
  effortWithoutOff?: EnrichedRouterModel["effortWithoutOff"];
  upstream?: EnrichedRouterModel["upstream"];
  upstreams?: EnrichedRouterModel["upstreams"];
  capabilities?: EnrichedRouterModel["capabilities"];
  routerCapabilities?: RouterCapabilityReport;
};

/**
 * Runtime-side metadata recorded for operator-configured `models.providers` rows.
 * Kept separate from `discoveredMetadataByKey` so discovery refreshes never wipe
 * configured rows.
 */
export type ConfiguredModelMetadata = {
  /** Explicit operator-configured `canonicalRef`, verified against the signed curated catalogue. */
  canonicalRef?: string;
  /**
   * Canonical `anthropic/<id>` inferred solely for effort/thinking facts when a
   * non-curated configured provider row speaks `anthropic-messages` with a curated
   * Anthropic model id.
   */
  anthropicEffortCanonicalRef?: string;
  api?: string;
};

const discoveredMetadataByKey = new Map<string, DiscoveredModelMetadata>();
const configuredMetadataByKey = new Map<string, ConfiguredModelMetadata>();
const discoveredKeysByProvider = new Map<string, Set<string>>();
const discoveredModelIdByKey = new Map<string, string>();

function providerKey(provider: string): string {
  return normalizeProviderId(provider) || provider.trim().toLowerCase();
}

function metaKey(provider: string, modelId: string): string {
  return `${providerKey(provider)}::${modelId.trim().toLowerCase()}`;
}

export function normalizeVerifiedCanonicalRef(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const parsed = splitCanonicalRef(raw);
  if (!parsed || !isCuratedModel(parsed.provider, parsed.modelId)) {
    return undefined;
  }
  const resolvedId = curatedRowIdForSpelling(parsed.provider, parsed.modelId) ?? parsed.modelId;
  return `${parsed.provider}/${resolvedId}`;
}

/**
 * Resolve a curated row's own backing canonical `<provider>/<modelId>` when a signed
 * curated provider delegates via `inheritsFrom` (e.g. `player-one-provider/*`) or the
 * private `player-one-provider/player-one-ai` plan mapping. Returns undefined for direct
 * models and non-curated providers.
 */
export function resolveCuratedCanonicalTarget(
  provider: string,
  modelId: string,
): { provider: string; modelId: string; canonicalRef: string } | undefined {
  const normalizedProvider = normalizeProviderId(provider) || provider.trim().toLowerCase();
  if (!isCuratedProvider(normalizedProvider)) {
    return undefined;
  }
  const canonicalRef = normalizeVerifiedCanonicalRef(
    curatedCanonicalRef(provider, modelId) ?? playerOnePlanCanonicalRef({ provider, id: modelId }),
  );
  if (!canonicalRef) {
    return undefined;
  }
  const parsed = splitCanonicalRef(canonicalRef);
  if (!parsed) {
    return undefined;
  }
  return {
    provider: parsed.provider,
    modelId: parsed.modelId,
    canonicalRef: `${parsed.provider}/${parsed.modelId}`,
  };
}

function inferConfiguredAnthropicEffortRef(
  provider: string,
  api: string | undefined,
  modelId: string,
): string | undefined {
  if (api !== "anthropic-messages" || isCuratedProvider(provider) || !isCuratedModel("anthropic", modelId)) {
    return undefined;
  }
  const resolvedId = curatedRowIdForSpelling("anthropic", modelId) ?? modelId.trim();
  return `anthropic/${resolvedId}`;
}

function extractConfiguredModelMetadata(
  provider: string,
  providerApi: string | undefined,
  model: unknown,
): { id: string; meta: ConfiguredModelMetadata } | undefined {
  if (!model || typeof model !== "object") {
    return undefined;
  }
  const rawId = (model as { id?: unknown }).id;
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!id) {
    return undefined;
  }
  const rawModelApi = (model as { api?: unknown }).api;
  const api = typeof rawModelApi === "string" && rawModelApi.trim() ? rawModelApi.trim() : providerApi;
  const canonicalRef = normalizeVerifiedCanonicalRef((model as { canonicalRef?: unknown }).canonicalRef);
  const anthropicEffortCanonicalRef = canonicalRef ? undefined : inferConfiguredAnthropicEffortRef(provider, api, id);
  if (!canonicalRef && !anthropicEffortCanonicalRef) {
    return undefined;
  }
  return {
    id,
    meta: {
      ...(canonicalRef ? { canonicalRef } : {}),
      ...(anthropicEffortCanonicalRef ? { anthropicEffortCanonicalRef } : {}),
      ...(api ? { api } : {}),
    },
  };
}

export function resolveConfiguredMetadataFromConfig(
  cfg: PlayerOneConfig | undefined,
  provider: string,
  modelId: string,
): ConfiguredModelMetadata | undefined {
  const providers = cfg?.models?.providers;
  if (!providers || typeof providers !== "object") {
    return undefined;
  }
  const normalizedTargetProvider = normalizeProviderId(provider) || provider.trim().toLowerCase();
  const normalizedTargetModel = modelId.trim().toLowerCase();
  if (!normalizedTargetProvider || !normalizedTargetModel) {
    return undefined;
  }
  for (const [providerRaw, providerValue] of Object.entries(providers)) {
    const normalizedProvider = normalizeProviderId(providerRaw) || providerRaw.trim().toLowerCase();
    if (normalizedProvider !== normalizedTargetProvider || isCuratedProvider(normalizedProvider)) {
      continue;
    }
    if (!providerValue || typeof providerValue !== "object") {
      continue;
    }
    const rawProviderApi = (providerValue as { api?: unknown }).api;
    const providerApi = typeof rawProviderApi === "string" && rawProviderApi.trim() ? rawProviderApi.trim() : undefined;
    const models = (providerValue as { models?: unknown }).models;
    if (!Array.isArray(models)) {
      continue;
    }
    for (const model of models) {
      const extracted = extractConfiguredModelMetadata(normalizedProvider, providerApi, model);
      if (extracted && extracted.id.toLowerCase() === normalizedTargetModel) {
        return extracted.meta;
      }
    }
  }
  return undefined;
}

export function syncConfiguredModelMetadata(cfg: PlayerOneConfig | undefined): void {
  configuredMetadataByKey.clear();
  const providers = cfg?.models?.providers;
  if (!providers || typeof providers !== "object") {
    return;
  }
  for (const [providerRaw, providerValue] of Object.entries(providers)) {
    const normalizedProvider = normalizeProviderId(providerRaw) || providerRaw.trim().toLowerCase();
    if (!normalizedProvider || isCuratedProvider(normalizedProvider)) {
      continue;
    }
    if (!providerValue || typeof providerValue !== "object") {
      continue;
    }
    const rawProviderApi = (providerValue as { api?: unknown }).api;
    const providerApi = typeof rawProviderApi === "string" && rawProviderApi.trim() ? rawProviderApi.trim() : undefined;
    const models = (providerValue as { models?: unknown }).models;
    if (!Array.isArray(models)) {
      continue;
    }
    for (const model of models) {
      const extracted = extractConfiguredModelMetadata(normalizedProvider, providerApi, model);
      if (extracted) {
        configuredMetadataByKey.set(metaKey(normalizedProvider, extracted.id), extracted.meta);
      }
    }
  }
}

export function getConfiguredModelMetadata(provider: string, modelId: string): ConfiguredModelMetadata | undefined {
  return configuredMetadataByKey.get(metaKey(provider, modelId));
}

export function clearConfiguredModelMetadata(): void {
  configuredMetadataByKey.clear();
}

function forgetDiscoveredKey(key: string): void {
  discoveredMetadataByKey.delete(key);
  discoveredModelIdByKey.delete(key);
  const provider = key.slice(0, key.indexOf("::"));
  const keys = discoveredKeysByProvider.get(provider);
  keys?.delete(key);
  if (keys?.size === 0) {
    discoveredKeysByProvider.delete(provider);
  }
}

export function setDiscoveredModelMetadata(provider: string, modelId: string, meta: DiscoveredModelMetadata): void {
  const key = metaKey(provider, modelId);
  discoveredMetadataByKey.set(key, meta);
  discoveredModelIdByKey.set(key, modelId.trim());
  const owner = providerKey(provider);
  let keys = discoveredKeysByProvider.get(owner);
  if (!keys) {
    keys = new Set();
    discoveredKeysByProvider.set(owner, keys);
  }
  keys.add(key);
}

export function getDiscoveredModelMetadata(provider: string, modelId: string): DiscoveredModelMetadata | undefined {
  return discoveredMetadataByKey.get(metaKey(provider, modelId));
}

export function listDiscoveredModelIdsForProvider(provider: string): string[] {
  const keys = discoveredKeysByProvider.get(providerKey(provider));
  if (!keys) {
    return [];
  }
  const out: string[] = [];
  for (const key of keys) {
    const id = discoveredModelIdByKey.get(key);
    if (id) {
      out.push(id);
    }
  }
  return out;
}

export function clearDiscoveredModelMetadata(provider?: string): void {
  if (!provider) {
    discoveredMetadataByKey.clear();
    discoveredKeysByProvider.clear();
    discoveredModelIdByKey.clear();
    return;
  }
  for (const key of discoveredKeysByProvider.get(providerKey(provider)) ?? []) {
    forgetDiscoveredKey(key);
  }
}

export function retainDiscoveredModelMetadataFor(providers: Iterable<string>): void {
  const keep = new Set<string>();
  for (const provider of providers) {
    keep.add(providerKey(provider));
  }
  for (const provider of discoveredKeysByProvider.keys()) {
    if (!keep.has(provider)) {
      clearDiscoveredModelMetadata(provider);
    }
  }
}

export function retainDiscoveredModelIds(provider: string, modelIds: Iterable<string>): void {
  const keys = discoveredKeysByProvider.get(providerKey(provider));
  if (!keys) {
    return;
  }
  const keep = new Set<string>();
  for (const id of modelIds) {
    keep.add(metaKey(provider, id));
  }
  for (const key of keys) {
    if (!keep.has(key)) {
      forgetDiscoveredKey(key);
    }
  }
}
