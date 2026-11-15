/**
 * The memory providers, and which one keeps a space: the only place a
 * provider's name is known (private-repo/1p/plans/memory-space-providers/
 * sections/05-two-seams-sources-and-saves.md). `providerFor` grew from the
 * Folds' `getBackendForSource`: search, the read action and the span reader
 * ask it, and read what the provider declares rather than its name.
 *
 * Adding a provider is one folder beside these and one line here: what it
 * declares, how its spaces open, and, if it takes saves, its save entry.
 */

import { sourceBackendKind } from "../context-sources/source-backend.js";
import { foldCloudProvider } from "./fold-cloud/index.js";
import { foldCommunityProvider } from "./fold-community/index.js";
import { instanceIndexProvider } from "./instance-index/index.js";
import type { MemoryProvider, MemoryProviderId, SpaceProvider } from "./types.js";

export const MEMORY_PROVIDERS: readonly MemoryProvider[] = [
  instanceIndexProvider,
  foldCommunityProvider,
  foldCloudProvider,
];

const SPACE_PROVIDERS: readonly SpaceProvider[] = [foldCommunityProvider, foldCloudProvider];

export function memoryProvider(id: MemoryProviderId): MemoryProvider {
  const provider = MEMORY_PROVIDERS.find((entry) => entry.id === id);
  if (!provider) {
    throw new Error(`unknown memory provider: ${id}`);
  }
  return provider;
}

/** The provider that keeps one Fold source, by the backend its row stores. A
 *  row with none is Fold Community's, as rows older than Fold are. */
export function providerFor(source: { config: unknown }): SpaceProvider {
  const backend = sourceBackendKind(source);
  return SPACE_PROVIDERS.find((provider) => provider.sourceBackend === backend) ?? foldCommunityProvider;
}
