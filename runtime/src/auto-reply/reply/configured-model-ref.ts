/**
 * The model an operator set for a channel or for heartbeats (`channels.modelByChannel`, `sentry.model`), as a ref.
 *
 * A name with no provider, such as `opus`, is the model the catalogue gives that name, whatever provider the chat's
 * default runs on. It is read against the default's provider, as any bare id is, when that provider has the model
 * itself (under its own spelling too: OpenRouter's `anthropic/<id>`), when the catalogue gives the name to no provider
 * or to more than one, or when the provider it belongs to isn't connected. An alias in the config's model list goes
 * first, whether the operator wrote it or loading the config labelled the model with its catalogue name.
 *
 * A name is no hand pick of an account: when every account that could serve the model is kept for hand picks, the name
 * stays with the default's provider.
 */

import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import {
  catalogueProviderFor,
  type ModelAliasIndex,
  type ModelRef,
  resolveModelRefFromString,
} from "../../agents/model-selection.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { listDiscoveredModelIdsForProvider } from "../../agents/providers/discovered-model-metadata.js";
import { listLiveModelIds } from "../../agents/providers/discovery-cache.js";
import { providerConnection } from "../../agents/providers/row-wire.js";
import { readChatRowJudge } from "../../agents/routing/chat-row-routability.js";
import { resolveProviderConnectivity } from "../../agents/routing/router.js";
import { isCatalogueModelIdOf } from "../../catalog/catalogue-model-ids.js";
import { curatedBareModelCandidates } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";

/** Whether `ref`'s provider has the model: in the catalogue, in the operator's config, or in its own live list. */
function hasModel(cfg: PlayerOneConfig, { provider, model }: ModelRef): boolean {
  const same = (other: string | undefined) => other?.trim().toLowerCase() === model.toLowerCase();
  return (
    isCatalogueModelIdOf(catalogueProviderFor(provider), model) ||
    (providerConnection(cfg, provider)?.models ?? []).some((row) => same(row?.id)) ||
    listDiscoveredModelIdsForProvider(provider).some(same) ||
    listLiveModelIds(provider).some(same)
  );
}

function isConnected(cfg: PlayerOneConfig, provider: string): boolean {
  const wanted = normalizeProviderId(provider);
  return resolveProviderConnectivity(cfg).ids.some((id) => normalizeProviderId(id) === wanted);
}

export function resolveConfiguredModelName(params: {
  cfg: PlayerOneConfig;
  raw: string;
  defaultProvider: string;
  aliasIndex: ModelAliasIndex;
}): ModelRef | undefined {
  const { cfg, raw, defaultProvider, aliasIndex } = params;
  const read = resolveModelRefFromString({ raw, defaultProvider, aliasIndex });
  const name = splitTrailingAuthProfile(raw).model;
  if (!read || read.alias || name.includes("/") || hasModel(cfg, read.ref)) {
    return read?.ref;
  }
  const [only, ...others] = curatedBareModelCandidates(name);
  if (!only || others.length > 0) {
    return read.ref;
  }
  const named = { provider: only.provider, model: only.id };
  return isConnected(cfg, named.provider) && readChatRowJudge()(named).routable ? named : read.ref;
}
