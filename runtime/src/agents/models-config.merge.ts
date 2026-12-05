import { isCuratedModel, isCuratedProvider } from "../catalog/curated-models.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import type { ProviderConfig } from "./models-config.providers.js";

/**
 * A row the retired inject-curated-models step wrote, as opposed to one an
 * operator authored. The injector copied whole curated rows into per-agent
 * models.json, picker copy included; `releasedAt` and `tagline` exist only in
 * the catalogue's vocabulary and nobody types them into a provider row by
 * hand. Either one is the fingerprint.
 */
function looksLikeInjectedCuratedRow(model: unknown): boolean {
  if (!model || typeof model !== "object") {
    return false;
  }
  const row = model as { releasedAt?: unknown; tagline?: unknown };
  return typeof row.releasedAt === "string" || typeof row.tagline === "string";
}

/**
 * Drops rows that the injector wrote for a curated provider and that the
 * catalogue has since retired. Everything else survives: operator-authored
 * rows (no fingerprint), rows for ids the catalogue still carries, and any
 * provider the catalogue does not curate at all, which is where custom
 * providers live.
 *
 * This runs only on a block the merge carries forward because config no
 * longer mentions the provider. That is the one path where a stale row has
 * nothing to overwrite it: the injector is gone, the boot routing scan never
 * descends into provider rows, and the block was being copied verbatim on
 * every regeneration. The live case was xai/grok-4.3 still selectable on mai
 * a month after its catalogue row was removed, with "?" for context because
 * the picker had no catalogue metadata to overlay.
 */
/** One row the prune removed, for the write log: `provider/id` is what an operator greps for. */
export type PrunedModelRow = { provider: string; id: string };

export function pruneRetiredCuratedSnapshots(
  providerKey: string,
  entry: ProviderConfig,
  dropped?: PrunedModelRow[],
): ProviderConfig {
  if (!isCuratedProvider(providerKey) || !Array.isArray(entry.models)) {
    return entry;
  }
  const kept = entry.models.filter((model) => {
    if (!looksLikeInjectedCuratedRow(model)) {
      return true;
    }
    const id = getProviderModelId(model);
    if (id.length === 0 || isCuratedModel(providerKey, id)) {
      return true;
    }
    dropped?.push({ provider: providerKey, id });
    return false;
  });
  return kept.length === entry.models.length ? entry : { ...entry, models: kept };
}

export type ExistingProviderConfig = ProviderConfig & {
  apiKey?: string;
  baseUrl?: string;
  api?: string;
};

function isPositiveFiniteTokenLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function resolvePreferredTokenLimit(params: {
  explicitPresent: boolean;
  explicitValue: unknown;
  implicitValue: unknown;
}): number | undefined {
  if (params.explicitPresent && isPositiveFiniteTokenLimit(params.explicitValue)) {
    return params.explicitValue;
  }
  if (isPositiveFiniteTokenLimit(params.implicitValue)) {
    return params.implicitValue;
  }
  return isPositiveFiniteTokenLimit(params.explicitValue) ? params.explicitValue : undefined;
}

function getProviderModelId(model: unknown): string {
  if (!model || typeof model !== "object") {
    return "";
  }
  const id = (model as { id?: unknown }).id;
  return typeof id === "string" ? id.trim() : "";
}

export function mergeProviderModels(implicit: ProviderConfig, explicit: ProviderConfig): ProviderConfig {
  const implicitModels = Array.isArray(implicit.models) ? implicit.models : [];
  const explicitModels = Array.isArray(explicit.models) ? explicit.models : [];
  const implicitHeaders =
    implicit.headers && typeof implicit.headers === "object" && !Array.isArray(implicit.headers)
      ? implicit.headers
      : undefined;
  const explicitHeaders =
    explicit.headers && typeof explicit.headers === "object" && !Array.isArray(explicit.headers)
      ? explicit.headers
      : undefined;
  if (implicitModels.length === 0) {
    return {
      ...implicit,
      ...explicit,
      ...(implicitHeaders || explicitHeaders
        ? {
            headers: {
              ...implicitHeaders,
              ...explicitHeaders,
            },
          }
        : {}),
    };
  }

  const implicitById = new Map(
    implicitModels.map((model) => [getProviderModelId(model), model] as const).filter(([id]) => Boolean(id)),
  );
  const seen = new Set<string>();

  const mergedModels = explicitModels.map((explicitModel) => {
    const id = getProviderModelId(explicitModel);
    if (!id) {
      return explicitModel;
    }
    seen.add(id);
    const implicitModel = implicitById.get(id);
    if (!implicitModel) {
      return explicitModel;
    }

    const contextWindow = resolvePreferredTokenLimit({
      explicitPresent: "contextWindow" in explicitModel,
      explicitValue: explicitModel.contextWindow,
      implicitValue: implicitModel.contextWindow,
    });
    const maxTokens = resolvePreferredTokenLimit({
      explicitPresent: "maxTokens" in explicitModel,
      explicitValue: explicitModel.maxTokens,
      implicitValue: implicitModel.maxTokens,
    });

    return {
      ...explicitModel,
      input: implicitModel.input,
      reasoning: "reasoning" in explicitModel ? explicitModel.reasoning : implicitModel.reasoning,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    };
  });

  for (const implicitModel of implicitModels) {
    const id = getProviderModelId(implicitModel);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    mergedModels.push(implicitModel);
  }

  return {
    ...implicit,
    ...explicit,
    ...(implicitHeaders || explicitHeaders
      ? {
          headers: {
            ...implicitHeaders,
            ...explicitHeaders,
          },
        }
      : {}),
    models: mergedModels,
  };
}

export function mergeProviders(params: {
  implicit?: Record<string, ProviderConfig> | null;
  explicit?: Record<string, ProviderConfig> | null;
}): Record<string, ProviderConfig> {
  const out: Record<string, ProviderConfig> = params.implicit ? { ...params.implicit } : {};
  for (const [key, explicit] of Object.entries(params.explicit ?? {})) {
    const providerKey = key.trim();
    if (!providerKey) {
      continue;
    }
    const implicit = out[providerKey];
    out[providerKey] = implicit ? mergeProviderModels(implicit, explicit) : explicit;
  }
  return out;
}

function resolveProviderApi(entry: { api?: unknown } | undefined): string | undefined {
  if (typeof entry?.api !== "string") {
    return undefined;
  }
  const api = entry.api.trim();
  return api || undefined;
}

function resolveModelApiSurface(entry: { models?: unknown } | undefined): string | undefined {
  if (!Array.isArray(entry?.models)) {
    return undefined;
  }

  const apis = entry.models
    .flatMap((model) => {
      if (!model || typeof model !== "object") {
        return [];
      }
      const api = (model as { api?: unknown }).api;
      return typeof api === "string" && api.trim() ? [api.trim()] : [];
    })
    .toSorted();

  return apis.length > 0 ? JSON.stringify(apis) : undefined;
}

function resolveProviderApiSurface(entry: ExistingProviderConfig | ProviderConfig | undefined): string | undefined {
  return resolveProviderApi(entry) ?? resolveModelApiSurface(entry);
}

/**
 * A provider entry with no key held in `models.json` itself: a key is the
 * provider's connection's, written fresh from its account on every build, and a
 * literal left from an older build (a retired inline config key, an old
 * plaintext account) is never carried forward, so nothing that reads
 * `models.json` can call a provider on it (plan one-provider-connection, phase
 * 7). An environment variable's name goes too: pi reads that variable for the
 * entry, and a provider key in the environment never calls a provider. A
 * non-secret marker that is no name (local, ADC, AWS, SecretRef) stays.
 */
function withoutLiteralApiKey<T extends { apiKey?: unknown }>(entry: T): T {
  if (typeof entry.apiKey !== "string" || isNonSecretApiKeyMarker(entry.apiKey, { includeEnvVarName: false })) {
    return entry;
  }
  const { apiKey: _literal, ...rest } = entry; // secret-scan-ok: variable, not a literal
  return rest as T;
}

function shouldPreserveExistingBaseUrl(params: {
  providerKey: string;
  existing: ExistingProviderConfig;
  nextEntry: ProviderConfig;
  explicitBaseUrlProviders: ReadonlySet<string>;
}): boolean {
  const { providerKey, existing, nextEntry, explicitBaseUrlProviders } = params;
  const existingApi = resolveProviderApiSurface(existing);
  const nextApi = resolveProviderApiSurface(nextEntry);
  if (
    // Bedrock Converse endpoints are regional and decided on every build by the
    // host's settings or connection: a preserved endpoint would freeze the
    // region a Bedrock API key is pinned to (bedrock-request-shape.ts).
    nextApi === "bedrock-converse-stream" ||
    existingApi === "bedrock-converse-stream" ||
    explicitBaseUrlProviders.has(providerKey) ||
    typeof existing.baseUrl !== "string" ||
    existing.baseUrl.length === 0
  ) {
    return false;
  }

  return !existingApi || !nextApi || existingApi === nextApi;
}

export function mergeWithExistingProviderSecrets(params: {
  nextProviders: Record<string, ProviderConfig>;
  existingProviders: Record<string, ExistingProviderConfig>;
  secretRefManagedProviders: ReadonlySet<string>;
  explicitBaseUrlProviders: ReadonlySet<string>;
  /** Collector, same shape as secretRefManagedProviders: filled with every row the prune drops. */
  prunedRows?: PrunedModelRow[];
}): Record<string, ProviderConfig> {
  const { nextProviders, existingProviders, explicitBaseUrlProviders } = params;
  const mergedProviders: Record<string, ProviderConfig> = {};
  for (const [key, entry] of Object.entries(existingProviders)) {
    // Carried forward only when config no longer mentions the provider (the
    // loop below replaces every key config does define), so this is the seam
    // where an injected-and-retired row would otherwise live forever.
    mergedProviders[key] =
      key in nextProviders ? entry : withoutLiteralApiKey(pruneRetiredCuratedSnapshots(key, entry, params.prunedRows));
  }
  for (const [key, newEntry] of Object.entries(nextProviders)) {
    const existing = existingProviders[key];
    if (!existing) {
      mergedProviders[key] = newEntry;
      continue;
    }
    const preserved: Record<string, unknown> = {};
    if (
      shouldPreserveExistingBaseUrl({
        providerKey: key,
        existing,
        nextEntry: newEntry,
        explicitBaseUrlProviders,
      })
    ) {
      preserved.baseUrl = existing.baseUrl;
    }
    mergedProviders[key] = { ...newEntry, ...preserved };
  }
  return mergedProviders;
}
