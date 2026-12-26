/**
 * The accounts that pay as a named one does: itself first, then the others of its router connection that may be used by
 * themselves (`payer-affinity.ts`). A direct account, or one whose provider allows no move between accounts, is alone.
 */

import { resolvePayerAffinityProfilesForSet } from "../../agents/auth-profiles/payer-affinity.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { keptForPick } from "./only-when-picked.js";

export function samePayerAs(params: {
  store: AuthProfileStore;
  profileId: string;
  provider: string;
  poolId?: string;
}): string[] {
  const { store, profileId, provider, poolId } = params;
  return resolvePayerAffinityProfilesForSet({
    store,
    profileIds: [profileId],
    provider,
    ...(poolId ? { poolId } : {}),
    includeSameConnectionSiblings: true,
    onlyWhenPickedToo: poolId === undefined,
  }).filter((id) => id === profileId || !keptForPick(store, id));
}
