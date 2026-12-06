import type { PlayerOneConfig } from "../../config/types.player-one.js";

/**
 * Remove one profile's registration (`auth.profiles.<id>`) and every mention of
 * it in `auth.order` from a config object, in place. An emptied provider list is
 * deleted rather than left as `[]` (to a reader treating the list as exhaustive,
 * `[]` says no account is acceptable), and so is an emptied `auth.order`.
 * Shared by `onboard.auth.remove` and the router leftovers heal.
 */
export function removeProfileReferencesFromConfig(config: PlayerOneConfig, profileId: string): boolean {
  let changed = false;

  if (config.auth?.profiles?.[profileId]) {
    delete config.auth.profiles[profileId];
    changed = true;
  }

  if (config.auth?.order && typeof config.auth.order === "object") {
    for (const [provider, ids] of Object.entries(config.auth.order)) {
      if (!Array.isArray(ids)) {
        continue;
      }
      const filtered = ids.filter((id): id is string => id !== profileId);
      if (filtered.length === ids.length) {
        continue;
      }
      changed = true;
      if (filtered.length > 0) {
        config.auth.order[provider] = filtered;
      } else {
        delete config.auth.order[provider];
      }
    }
    if (Object.keys(config.auth.order).length === 0) {
      delete config.auth.order;
    }
  }

  return changed;
}
