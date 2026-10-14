import { curatedCanonicalModelId, curatedProviderApi } from "player-one/plugin-sdk/curated-models";
import {
  curatedDefaultModelRef,
  curatedModelDefinitionsForProvider,
  type ModelDefinitionConfig,
} from "player-one/plugin-sdk/provider-models";

// The curated catalogue is xAI's only model source: there is no list in code
// and no fallback id. Every read below is made when it is asked, never at
// import, so a refreshed catalogue reaches the next call.

export const XAI_BASE_URL = "https://api.x.ai/v1";

const PROVIDER_ID = "xai";

/** The two APIs xAI serves its models on. */
export type XaiApi = "openai-completions" | "openai-responses";

/**
 * The API xAI's models are served on where an instance's config names none:
 * the catalogue's, the one owner of that default (#867). An instance's
 * `models.providers.xai.api` wins over it at dispatch.
 */
export function xaiCatalogueApi(): XaiApi {
  const api = curatedProviderApi(PROVIDER_ID);
  if (api === "openai-completions" || api === "openai-responses") {
    return api;
  }
  throw new Error(`the model catalogue serves xAI on ${String(api)}, which the xAI extension cannot drive`);
}

/** `xai/<id>` of xAI's recommended catalogue row, or undefined when the catalogue has none (onboarding then seeds no model). */
export function xaiDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(PROVIDER_ID);
}

/**
 * xAI's dispatchable catalogue rows as provider model definitions. The API is
 * the provider's (chat completions or responses, chosen at setup), so a row's
 * own api is left off.
 */
export function buildXaiCatalogModels(): ModelDefinitionConfig[] {
  return curatedModelDefinitionsForProvider(PROVIDER_ID).map(({ api: _api, ...definition }) => definition);
}

/** The definition of the catalogue row `modelId` names (its id or an other id, ignoring case), or undefined for any other id. */
export function resolveXaiCatalogEntry(modelId: string): ModelDefinitionConfig | undefined {
  const id = curatedCanonicalModelId(PROVIDER_ID, modelId.trim());
  return buildXaiCatalogModels().find((definition) => definition.id === id);
}
