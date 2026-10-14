import type { ProviderResolveDynamicModelContext, ProviderRuntimeModel } from "player-one/plugin-sdk/core";
import { applyXaiModelCompat, normalizeModelCompat } from "player-one/plugin-sdk/provider-models";
import { resolveXaiCatalogEntry, XAI_BASE_URL, xaiCatalogueApi } from "./model-definitions.js";

/**
 * pi 0.82 widens Model<Api>["compat"] to a union of per-API compat shapes, so
 * the runtime model no longer satisfies applyXaiModelCompat's constraint
 * directly; intersect it with the helper's parameter type for the call.
 */
type XaiCompatModel = ProviderRuntimeModel & Parameters<typeof applyXaiModelCompat>[0];

/**
 * A runtime model for an xAI catalogue row the registry does not hold yet, on
 * the configured endpoint. Any id that names no catalogue row resolves to
 * nothing: the catalogue is xAI's only model source.
 */
export function resolveXaiCatalogueModel(params: {
  providerId: string;
  ctx: ProviderResolveDynamicModelContext;
}): ProviderRuntimeModel | undefined {
  const definition = resolveXaiCatalogEntry(params.ctx.modelId);
  if (!definition) {
    return undefined;
  }

  return applyXaiModelCompat(
    normalizeModelCompat({
      id: definition.id,
      name: definition.name,
      api: params.ctx.providerConfig?.api ?? xaiCatalogueApi(),
      provider: params.providerId,
      baseUrl: params.ctx.providerConfig?.baseUrl ?? XAI_BASE_URL,
      reasoning: definition.reasoning,
      input: definition.input,
      cost: definition.cost,
      contextWindow: definition.contextWindow,
      maxTokens: definition.maxTokens,
    } as ProviderRuntimeModel) as XaiCompatModel,
  );
}
