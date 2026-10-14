// Which vault items the platform owns rather than the operator.
//
// The gateway reconciles some credentials from the platform's own environment
// at every boot (`managed-infrastructure-credentials.ts`): today the Groq key
// Player One Provider transcribes voice with. Those items belong to the instance, not
// to the customer, so a backup never carries them, a restore never overwrites
// the target's own, and the fresh check does not count them as the operator's
// data. This module is the one owner of that fact; it is kept free of the auth
// profile and vault runtime imports so the backup layer can load it cheaply.

import type { VaultItemMetadata } from "./types.js";

/** Provenance source type of a credential the gateway reconciles from the platform's environment at boot. */
export const MANAGED_INFRASTRUCTURE_SOURCE_TYPE = "managed-infrastructure-env" as const;

/** The platform's Groq key, reconciled into the vault for Player One Provider's voice transcription. */
export const MANAGED_GROQ_ENV_NAME = "GROQ_API_KEY";

/** Every environment variable whose value the platform owns and reconciles into the vault. */
export const MANAGED_INFRASTRUCTURE_ENV_NAMES: readonly string[] = [MANAGED_GROQ_ENV_NAME];

/** Where a legacy copy of a platform key came from before the managed sync adopted it. */
const LEGACY_ENV_SOURCE_TYPES: ReadonlySet<string> = new Set(["process-env", "config-env"]);

/** Tags the managed sync puts on a legacy copy it keeps and protects. */
const PROTECTED_LEGACY_TAGS = ["managed", "infrastructure"] as const;

/**
 * True when the item is a platform-managed credential: the one the gateway
 * reconciles from its environment, or a legacy copy of that key the sync kept
 * and protected (its original environment source, tagged managed and
 * infrastructure). Reads metadata only, so it works on a listing.
 */
export function isPlatformManagedVaultItem(metadata: Pick<VaultItemMetadata, "tags" | "provenance">): boolean {
  const provenance = metadata.provenance;
  if (!provenance) {
    return false;
  }
  if (provenance.sourceType === MANAGED_INFRASTRUCTURE_SOURCE_TYPE) {
    return true;
  }
  return (
    LEGACY_ENV_SOURCE_TYPES.has(provenance.sourceType) &&
    MANAGED_INFRASTRUCTURE_ENV_NAMES.some((name) => provenance.sourceId === `${provenance.sourceType}:${name}`) &&
    PROTECTED_LEGACY_TAGS.every((tag) => metadata.tags.includes(tag))
  );
}
