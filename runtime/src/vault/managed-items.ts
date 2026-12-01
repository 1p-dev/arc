// Which vault items the platform owns rather than the operator.
//
// The gateway reconciles some credentials from the platform's own environment
// at every boot (`managed-infrastructure-credentials.ts`): today the Groq key
// Player One Voice transcribes voice with. Those items belong to the instance, not
// to the customer, so a backup never carries them, a restore never overwrites
// the target's own, and the fresh check does not count them as the operator's
// data. This module is the one owner of that fact; it is kept free of the auth
// profile and vault runtime imports so the backup layer can load it cheaply.

import { PLAYER_ONE_PLAN_SOURCE_TYPE } from "../canon/player-one-plans.js";
import type { VaultItemMetadata } from "./types.js";

/** Provenance source type of a credential the gateway reconciles from the platform's environment at boot. */
export const MANAGED_INFRASTRUCTURE_SOURCE_TYPE = "managed-infrastructure-env" as const;

/** The platform's Groq key, reconciled into the vault for Player One Voice's voice transcription. */
export const MANAGED_GROQ_ENV_NAME = "GROQ_API_KEY";

/**
 * The auth profile id an earlier build linked the platform's Groq key as,
 * before it became Player One Voice's (`managed-infrastructure-credentials.ts`
 * removes that row at boot). Stored data, so it keeps the spelling it was
 * written with (operator ruling 45, private-repo/1p/plans/rename-player-one/PLAN.md).
 * Declared in `canon/legacy-names.ts`, re-exported here so
 * `canon/held-stored-formats.test.ts` can pin it without loading the vault
 * runtime.
 */
export { LEGACY_MANAGED_GROQ_PROFILE_ID } from "../canon/legacy-names.js";

/** Why a platform-managed key never becomes the key of an account (`provider-credentials.ts`). */
export const PLATFORM_MANAGED_KEY_LINK_REFUSAL = "This key belongs to Player One and cannot be linked to an account.";

/** Every environment variable whose value the platform owns and reconciles into the vault. */
export const MANAGED_INFRASTRUCTURE_ENV_NAMES: readonly string[] = [MANAGED_GROQ_ENV_NAME];

/** Where a legacy copy of a platform key came from before the managed sync adopted it. */
const LEGACY_ENV_SOURCE_TYPES: ReadonlySet<string> = new Set(["process-env", "config-env"]);

/** Tags the managed sync puts on a legacy copy it keeps and protects. */
const PROTECTED_LEGACY_TAGS = ["managed", "infrastructure"] as const;

/**
 * True when the item is a platform-managed credential: the one the gateway
 * reconciles from its environment, a Player One AI plan's key, or a legacy copy of that key the sync kept
 * and protected (its original environment source, tagged managed and
 * infrastructure). Reads metadata only, so it works on a listing.
 */
export function isPlatformManagedVaultItem(metadata: Pick<VaultItemMetadata, "tags" | "provenance">): boolean {
  const provenance = metadata.provenance;
  if (!provenance) {
    return false;
  }
  // A Player One AI plan's key (`agents/providers/player-one-plans.ts`) is the platform's too: it belongs to this
  // install's plan, never to a backup another install restores.
  if (
    provenance.sourceType === MANAGED_INFRASTRUCTURE_SOURCE_TYPE ||
    provenance.sourceType === PLAYER_ONE_PLAN_SOURCE_TYPE
  ) {
    return true;
  }
  return (
    LEGACY_ENV_SOURCE_TYPES.has(provenance.sourceType) &&
    MANAGED_INFRASTRUCTURE_ENV_NAMES.some((name) => provenance.sourceId === `${provenance.sourceType}:${name}`) &&
    PROTECTED_LEGACY_TAGS.every((tag) => metadata.tags.includes(tag))
  );
}
