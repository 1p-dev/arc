/**
 * Which provider keeps a memory space, from data alone: the provider of the
 * instance's own spaces, and the provider of a Fold source by the backend its
 * row stores. Reads the providers' declarations, never their clients, so the
 * 1p.db migration and the memory space registry ask without loading a Fold
 * client. `registry.ts` answers the same with the provider object
 * (`providerFor`, `instanceSpaceProvider`).
 */

import { sourceBackendKind } from "../context-sources/source-backend.js";
import { FOLD_CLOUD_ID, FOLD_CLOUD_SOURCE_BACKEND } from "./fold-cloud/declares.js";
import { FOLD_COMMUNITY_ID } from "./fold-community/declares.js";
import type { MemoryProviderId } from "./types.js";

/** The provider that keeps this instance's own Memory Spaces. */
export const INSTANCE_SPACE_PROVIDER_ID: MemoryProviderId = FOLD_COMMUNITY_ID;

/** The provider that keeps one Fold source's space. A row with no backend is Fold Community's, as rows older than Fold are. */
export function providerIdOfSource(source: { config: unknown }): MemoryProviderId {
  return sourceBackendKind(source) === FOLD_CLOUD_SOURCE_BACKEND ? FOLD_CLOUD_ID : FOLD_COMMUNITY_ID;
}
