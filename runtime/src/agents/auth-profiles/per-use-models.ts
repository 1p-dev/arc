/**
 * The models of one account that bill per use whatever the account's own billing says, for the Accounts page's line on
 * what can add to a bill: those the operator set to Pay per use, and those a local Ollama passes on to Ollama Cloud.
 * Nobody sets the billing of a cloud model, and one allowed with the account's own yes has no entry to find it by, so
 * they are read from the models the connection lists or its settings name. Whether Arc uses one is the caller's to ask.
 */

import { loadConfig } from "../../config/config.js";
import { runsOnOllamaCloud } from "../ollama-defaults.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { getDiscoveredModels } from "../providers/discovery-cache.js";
import { virtualProfileServesModel } from "./order.js";
import { accountOwnerBillingSetting } from "./owner-billing-read.js";
import { isKeylessStoredProfile } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

export function perUseModelsServed(store: AuthProfileStore, profileId: string): string[] {
  const set = Object.entries(accountOwnerBillingSetting(store, profileId)?.models ?? {}).flatMap(([id, entry]) =>
    entry.mode === "pay_per_use" ? [id] : [],
  );
  const known = new Set(set.map((id) => id.trim().toLowerCase()));
  const cloud = ollamaCloudModels(store, profileId).filter((id) => !known.has(id.trim().toLowerCase()));
  return [...set, ...new Set(cloud)].filter((id) => virtualProfileServesModel(store, profileId, id));
}

function ollamaCloudModels(store: AuthProfileStore, profileId: string): string[] {
  const provider = store.profiles[profileId]?.provider;
  if (!provider || !isKeylessStoredProfile(store, profileId)) {
    return [];
  }
  const wanted = normalizeProviderIdForAuth(provider);
  const configured = Object.entries(loadConfig().models?.providers ?? {}).flatMap(([id, entry]) =>
    normalizeProviderIdForAuth(id) === wanted ? (entry?.models ?? []) : [],
  );
  return [...getDiscoveredModels(provider), ...configured].map((model) => model.id).filter(runsOnOllamaCloud);
}
