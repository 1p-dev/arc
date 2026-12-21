/**
 * The providers an operator-written chain names: the default chain, a rule's
 * chain and a named list. At the upgrade a key whose provider appears here
 * stays routable (canon/account-routability.ts, `placementAtUpgrade`): the
 * operator already chose that provider by hand.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { ModelRoutingConfig, RoutingListRef } from "../../config/types.model-routing.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";

function modelsOf(ref: RoutingListRef | undefined): string[] {
  if (!ref) {
    return [];
  }
  if ("models" in ref && Array.isArray(ref.models)) {
    return ref.models;
  }
  return [];
}

export function providersNamedInWrittenChains(table: ModelRoutingConfig): Set<string> {
  const entries = [
    ...modelsOf(table.default),
    ...(table.rules ?? []).flatMap((rule) => modelsOf(rule.use)),
    ...Object.values(table.lists ?? {}).flatMap((list) => (Array.isArray(list?.models) ? list.models : [])),
  ];
  const providers = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") {
      continue;
    }
    const parsed = splitTrailingThinkingLevel(entry);
    if (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined || !parsed.ref) {
      continue;
    }
    const bare = splitTrailingAuthProfile(parsed.ref).model;
    const slash = bare.indexOf("/");
    if (slash > 0) {
      providers.add(normalizeProviderIdForAuth(bare.slice(0, slash).trim()));
    }
  }
  return providers;
}
