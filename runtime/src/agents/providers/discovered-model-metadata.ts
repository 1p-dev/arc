import {
  curatedCanonicalRef,
  curatedRowIdForSpelling,
  isCuratedModel,
  isCuratedProvider,
} from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeProviderId } from "../provider-id.js";
import { playerOnePlanCanonicalRef } from "./player-one-plan-models.js";
import type {
  EnrichedRouterModel,
  RouterCapabilityReport,
  RouterCostMode,
  RouterModelBilling,
  RouterModelMappingStatus,
} from "./router-provider.types.js";

/** Split a canonical `<provider>/<modelId>` reference into lowercase provider and trimmed model id. */
export function splitCanonicalRef(ref: string): { provider: string; modelId: string } | undefined {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return undefined;
  }
  const provider = trimmed.slice(0, slash).trim().toLowerCase();
  const modelId = trimmed.slice(slash + 1).trim();
  if (!provider || !modelId) {
    return undefined;
  }
  return { provider, modelId };
}

/** Runtime-side metadata recorded for discovered or synthesized models in the single ModelRegistry path. */
export type DiscoveredModelMetadata = {
  canonicalRef?: string;
  maker?: string;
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
  routerEffortLevels?: EnrichedRouterModel["routerEffortLevels"];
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

type IndexedRouterRow = {
  key: string;
  owner: string;
  provider: string;
  id: string;
  rank: readonly [number, number, number, string];
};

const discoveredRowsByCanonical = new Map<string, IndexedRouterRow[]>();
const discoveredCanonicalByKey = new Map<string, string>();
const CEILING_RANK: Readonly<Record<string, number>> = { max: 0, xhigh: 1, high: 2, medium: 3, low: 4, minimal: 5 };

function indexedRowRank(
  meta: DiscoveredModelMetadata,
  modelId: string,
  canonicalRef: string,
): IndexedRouterRow["rank"] | undefined {
  if (meta.pinnedEffort || meta.variant) {
    return undefined;
  }
  const ceiling = meta.effortCeiling ? (CEILING_RANK[meta.effortCeiling] ?? Object.keys(CEILING_RANK).length) : -1;
  const id = modelId.trim().toLowerCase();
  const makerId = canonicalRef.slice(canonicalRef.indexOf("/") + 1).toLowerCase();
  return [meta.effortCeiling ? 1 : 0, ceiling, id === makerId ? 0 : 1, id];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIndexedRows(a: IndexedRouterRow, b: IndexedRouterRow): number {
  return (
    compareText(a.owner, b.owner) ||
    a.rank[0] - b.rank[0] ||
    a.rank[1] - b.rank[1] ||
    a.rank[2] - b.rank[2] ||
    compareText(a.rank[3], b.rank[3])
  );
}

function unindexDiscoveredRow(key: string): void {
  const canonical = discoveredCanonicalByKey.get(key);
  if (canonical === undefined) {
    return;
  }
  discoveredCanonicalByKey.delete(key);
  const rows = discoveredRowsByCanonical.get(canonical);
  if (!rows) {
    return;
  }
  const at = rows.findIndex((row) => row.key === key);
  if (at >= 0) {
    rows.splice(at, 1);
  }
  if (rows.length === 0) {
    discoveredRowsByCanonical.delete(canonical);
  }
}

function forgetDiscoveredKey(key: string): void {
  unindexDiscoveredRow(key);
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
  unindexDiscoveredRow(key);
  discoveredMetadataByKey.set(key, meta);
  discoveredModelIdByKey.set(key, modelId.trim());
  const owner = providerKey(provider);
  let keys = discoveredKeysByProvider.get(owner);
  if (!keys) {
    keys = new Set();
    discoveredKeysByProvider.set(owner, keys);
  }
  keys.add(key);
  const verified = meta.canonicalRef ? normalizeVerifiedCanonicalRef(meta.canonicalRef) : undefined;
  const rank = verified ? indexedRowRank(meta, modelId, verified) : undefined;
  if (!verified || !rank) {
    return;
  }
  const row: IndexedRouterRow = { key, owner, provider: provider.trim(), id: modelId.trim(), rank };
  let rows = discoveredRowsByCanonical.get(verified);
  if (!rows) {
    rows = [];
    discoveredRowsByCanonical.set(verified, rows);
  }
  const at = rows.findIndex((other) => compareIndexedRows(row, other) < 0);
  rows.splice(at < 0 ? rows.length : at, 0, row);
  discoveredCanonicalByKey.set(key, verified);
}

/**
 * The discovered rows whose verified canonical model is `canonicalRef` (`<maker>/<id>`).
 * Sync map lookup; excludes pinned-effort and variant rows; ordered by provider id then rank.
 */
export function discoveredRowsServingCanonical(canonicalRef: string): Array<{ provider: string; id: string }> {
  const wanted = normalizeVerifiedCanonicalRef(canonicalRef);
  const rows = wanted ? discoveredRowsByCanonical.get(wanted) : undefined;
  if (!rows) {
    return [];
  }
  const out: Array<{ provider: string; id: string }> = [];
  for (const row of rows) {
    if (normalizeVerifiedCanonicalRef(discoveredMetadataByKey.get(row.key)?.canonicalRef) === wanted) {
      out.push({ provider: row.provider, id: row.id });
    }
  }
  return out;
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
    discoveredRowsByCanonical.clear();
    discoveredCanonicalByKey.clear();
    discoveredKeysByProvider.clear();
    discoveredModelIdByKey.clear();
    return;
  }
  for (const key of Array.from(discoveredKeysByProvider.get(providerKey(provider)) ?? [])) {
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
