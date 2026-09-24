// The curated catalogue, projected for a provider extension.
//
// A curated third-party provider's extension needs two things from the
// catalogue: its rows as dispatch definitions (for its `catalog.buildProvider`)
// and its recommended row as an onboarding default. Both are read from the
// catalogue in hand on every call, never captured at import, because a hosted
// catalogue can add, retire or re-recommend a row while the gateway runs. The
// catalogue is the provider's only model source: there is no list in code and
// no fallback id.

import {
  curatedRowsForProvider,
  recommendedModelForProvider,
  toModelDefinition,
  type CuratedModel,
} from "../catalog/curated-models.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";

/**
 * One row as a dispatch definition, or undefined for a row that cannot
 * dispatch: pi reads `cost.input` unguarded and needs a window and an output
 * cap, so a row missing any of api, cost, contextWindow or maxTokens is left
 * out rather than filled in here.
 */
function toProviderModelDefinition(row: CuratedModel): ModelDefinitionConfig | undefined {
  const definition = toModelDefinition(row);
  if (!definition.api || !definition.cost || !definition.contextWindow || !definition.maxTokens) {
    return undefined;
  }
  return {
    id: definition.id,
    name: definition.name,
    api: definition.api,
    reasoning: row.reasoning,
    input: definition.input ?? ["text"],
    cost: definition.cost,
    contextWindow: definition.contextWindow,
    maxTokens: definition.maxTokens,
    ...(definition.compat ? { compat: definition.compat } : {}),
    capabilities: definition.capabilities,
    releasedAt: definition.releasedAt,
    tagline: definition.tagline,
    description: definition.description,
    recommended: definition.recommended,
    tokenUsage: definition.tokenUsage,
  };
}

/** A provider's current catalogue rows that can dispatch, in catalogue order, read from the catalogue in hand. */
export function curatedModelDefinitionsForProvider(provider: string): ModelDefinitionConfig[] {
  return curatedRowsForProvider(provider).flatMap((row) => {
    const definition = toProviderModelDefinition(row);
    return definition ? [definition] : [];
  });
}

/**
 * `<provider>/<id>` of the provider's recommended row in the catalogue in
 * hand, or undefined when the catalogue has no row for the provider, in which
 * case the caller seeds no model.
 */
export function curatedDefaultModelRef(provider: string): string | undefined {
  const id = recommendedModelForProvider(provider);
  return id ? `${provider}/${id}` : undefined;
}
