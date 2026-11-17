/**
 * Which spaces this instance keeps in order: those whose provider declares
 * the instance's sleep, Engram (section 06, "Save, search and sleep go
 * through the provider"). A space backed by Fold sleeps at Fold and Engram
 * never runs on it, so no space is slept by two. A Memory Space's row that
 * records no provider is the instance's own, Fold Community's (section 05).
 *
 * Reads the providers' declarations alone, never their clients, so the
 * Engram coordinator can ask without loading a Fold client.
 */

import { FOLD_CLOUD_ID, foldCloudDeclares } from "./fold-cloud/declares.js";
import { FOLD_COMMUNITY_ID, foldCommunityDeclares } from "./fold-community/declares.js";
import { INSTANCE_INDEX_ID, instanceIndexDeclares } from "./instance-index/declares.js";
import { isMemoryProviderId, type MemoryProviderDeclares, type MemoryProviderId } from "./types.js";

const DECLARES: Readonly<Record<MemoryProviderId, MemoryProviderDeclares>> = {
  [INSTANCE_INDEX_ID]: instanceIndexDeclares,
  [FOLD_COMMUNITY_ID]: foldCommunityDeclares,
  [FOLD_CLOUD_ID]: foldCloudDeclares,
};

/** The provider a Memory Space's row records, or the instance's own when it records none. */
const ON_THE_INSTANCE: MemoryProviderId = FOLD_COMMUNITY_ID;

/** A provider this build does not know is not the instance's, so Engram leaves its space alone. */
export function keptInOrderHere(space: { provider?: unknown }): boolean {
  const provider = space.provider ?? ON_THE_INSTANCE;
  return isMemoryProviderId(provider) && DECLARES[provider].sleep === "instance";
}
