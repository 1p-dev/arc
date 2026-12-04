import fs from "node:fs";
import path from "node:path";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { modelKey, normalizeModelRef, normalizeProviderId } from "../agents/model-selection.js";
import { getDiscoveredModelMetadata } from "../agents/providers/discovered-model-metadata.js";
import type { NormalizedUsage } from "../agents/usage.js";
import { CURATED } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { getCachedGatewayModelPricing } from "../gateway/model-pricing-cache.js";

export type ModelCostConfig = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type UsageTotals = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
};

type ModelsJsonCostCache = {
  path: string;
  mtimeMs: number;
  entries: Map<string, ModelCostConfig>;
  unknownKeys: Set<string>;
};

let modelsJsonCostCache: ModelsJsonCostCache | null = null;

// Cost index from the runtime-owned curated catalogue, keyed by modelKey. This
// is the fallback that keeps usage cost display correct for curated models once
// the model-system v2 scrub removes their rows from 1p.json / models.json
// (those rows carry the catalogue cost today, written by the boot injector).
// Built once; the catalogue is static within a process.
let curatedCostIndex: Map<string, ModelCostConfig> | null = null;

function getCuratedCostIndex(): Map<string, ModelCostConfig> {
  if (curatedCostIndex) {
    return curatedCostIndex;
  }
  const entries = new Map<string, ModelCostConfig>();
  for (const rows of Object.values(CURATED)) {
    for (const model of rows) {
      if (!model.cost) {
        continue;
      }
      const normalized = normalizeModelRef(model.provider, model.id);
      entries.set(modelKey(normalized.provider, normalized.model), model.cost);
    }
  }
  curatedCostIndex = entries;
  return curatedCostIndex;
}

export function formatTokenCount(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "0";
  }
  const safe = Math.max(0, value);
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1)}m`;
  }
  if (safe >= 1_000) {
    const precision = safe >= 10_000 ? 0 : 1;
    const formattedThousands = (safe / 1_000).toFixed(precision);
    if (Number(formattedThousands) >= 1_000) {
      return `${(safe / 1_000_000).toFixed(1)}m`;
    }
    return `${formattedThousands}k`;
  }
  return String(Math.round(safe));
}

export function formatUsd(value?: number): string | undefined {
  if (value === undefined || !Number.isFinite(value)) {
    return undefined;
  }
  if (value >= 1) {
    return `$${value.toFixed(2)}`;
  }
  if (value >= 0.01) {
    return `$${value.toFixed(2)}`;
  }
  return `$${value.toFixed(4)}`;
}

function toResolvedModelKey(params: { provider?: string; model?: string }): string | null {
  const provider = params.provider?.trim();
  const model = params.model?.trim();
  if (!provider || !model) {
    return null;
  }
  const normalized = normalizeModelRef(provider, model);
  return modelKey(normalized.provider, normalized.model);
}

function buildProviderCostIndex(
  providers: Record<string, ModelProviderConfig> | undefined,
): Map<string, ModelCostConfig> {
  const entries = new Map<string, ModelCostConfig>();
  if (!providers) {
    return entries;
  }
  for (const [providerKey, providerConfig] of Object.entries(providers)) {
    const normalizedProvider = normalizeProviderId(providerKey);
    for (const model of providerConfig?.models ?? []) {
      if (model.costUnknown === true) {
        continue;
      }
      const normalized = normalizeModelRef(normalizedProvider, model.id);
      entries.set(modelKey(normalized.provider, normalized.model), model.cost);
    }
  }
  return entries;
}

function buildProviderCostUnknownKeys(providers: Record<string, ModelProviderConfig> | undefined): Set<string> {
  const unknown = new Set<string>();
  if (!providers) {
    return unknown;
  }
  for (const [providerKey, providerConfig] of Object.entries(providers)) {
    const normalizedProvider = normalizeProviderId(providerKey);
    for (const model of providerConfig?.models ?? []) {
      if (model.costUnknown === true) {
        const normalized = normalizeModelRef(normalizedProvider, model.id);
        unknown.add(modelKey(normalized.provider, normalized.model));
      }
    }
  }
  return unknown;
}

function loadModelsJsonCostCache(): ModelsJsonCostCache {
  const modelsPath = path.join(resolvePlayerOneCodingAgentDir(), "models.json");
  try {
    const stat = fs.statSync(modelsPath);
    if (
      modelsJsonCostCache &&
      modelsJsonCostCache.path === modelsPath &&
      modelsJsonCostCache.mtimeMs === stat.mtimeMs
    ) {
      return modelsJsonCostCache;
    }

    const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
      providers?: Record<string, ModelProviderConfig>;
    };
    const entries = buildProviderCostIndex(parsed.providers);
    const unknownKeys = buildProviderCostUnknownKeys(parsed.providers);
    modelsJsonCostCache = {
      path: modelsPath,
      mtimeMs: stat.mtimeMs,
      entries,
      unknownKeys,
    };
    return modelsJsonCostCache;
  } catch {
    const empty: ModelsJsonCostCache = {
      path: modelsPath,
      mtimeMs: -1,
      entries: new Map<string, ModelCostConfig>(),
      unknownKeys: new Set<string>(),
    };
    modelsJsonCostCache = empty;
    return empty;
  }
}

function loadModelsJsonCostIndex(): Map<string, ModelCostConfig> {
  return loadModelsJsonCostCache().entries;
}

/**
 * True when `(provider, model)` has explicitly unknown pricing (discovered or
 * config row marked `costUnknown: true` with no curated price), so placeholder
 * `{0,0,0,0}` costs written by pi-ai's unguarded `calculateCost` are treated as
 * unknown rather than `$0.00`.
 */
export function isModelCostUnknown(params: { provider?: string; model?: string; config?: PlayerOneConfig }): boolean {
  const key = toResolvedModelKey(params);
  if (!key) {
    return false;
  }
  if (getCuratedCostIndex().has(key)) {
    return false;
  }
  if (
    params.provider &&
    params.model &&
    getDiscoveredModelMetadata(params.provider, params.model)?.costUnknown === true
  ) {
    return true;
  }
  if (buildProviderCostUnknownKeys(params.config?.models?.providers).has(key)) {
    return true;
  }
  return loadModelsJsonCostCache().unknownKeys.has(key);
}

function findConfiguredProviderCost(params: {
  provider?: string;
  model?: string;
  config?: PlayerOneConfig;
}): ModelCostConfig | undefined {
  const key = toResolvedModelKey(params);
  if (!key) {
    return undefined;
  }
  return buildProviderCostIndex(params.config?.models?.providers).get(key);
}

export function resolveModelCostConfig(params: {
  provider?: string;
  model?: string;
  config?: PlayerOneConfig;
  /**
   * The run was served by an account on a plan (the run result's
   * `accountPlan`, or the session's `usageAccountPlan`): its messages were
   * priced at zero (agents/account-plan-cost.ts), so an estimate from its
   * token counts is zero too.
   */
  accountPlan?: boolean;
}): ModelCostConfig | undefined {
  const key = toResolvedModelKey(params);
  if (!key) {
    return undefined;
  }
  if (params.accountPlan === true) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  }

  const modelsJsonCost = loadModelsJsonCostIndex().get(key);
  if (modelsJsonCost) {
    return modelsJsonCost;
  }

  const configuredCost = findConfiguredProviderCost(params);
  if (configuredCost) {
    return configuredCost;
  }

  // Curated-catalogue cost: authoritative for our curated models and the value
  // their config rows carry today, so this preserves display cost after the
  // scrub. Checked before runtime (OpenRouter) pricing, which may not know a
  // curated id or would price it differently.
  const curatedCost = getCuratedCostIndex().get(key);
  if (curatedCost) {
    return curatedCost;
  }

  return getCachedGatewayModelPricing(params);
}

const toNumber = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

export function estimateUsageCost(params: {
  usage?: NormalizedUsage | UsageTotals | null;
  cost?: ModelCostConfig;
}): number | undefined {
  const usage = params.usage;
  const cost = params.cost;
  if (!usage || !cost) {
    return undefined;
  }
  const input = toNumber(usage.input);
  const output = toNumber(usage.output);
  const cacheRead = toNumber(usage.cacheRead);
  const cacheWrite = toNumber(usage.cacheWrite);
  const total = input * cost.input + output * cost.output + cacheRead * cost.cacheRead + cacheWrite * cost.cacheWrite;
  if (!Number.isFinite(total)) {
    return undefined;
  }
  return total / 1_000_000;
}

export function __resetUsageFormatCachesForTest(): void {
  modelsJsonCostCache = null;
  curatedCostIndex = null;
}
