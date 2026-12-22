/**
 * Whether every account a chat may use by itself declines a provider's model: a router's synced account that does not
 * list it, a per-key router whose last good list lacks it, or an account that refused it within the refusal memo's
 * window. Only what an account offers is read. Limits and cooldowns are not refusals, and stay the walk's.
 */

import { isModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { virtualAccountServesModel } from "../auth-profiles/virtual-account-fields.js";
import { accountListsModel } from "./router-account-lists.js";

export function everyAccountDeclinesModel(params: {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore | null;
  provider: string;
  modelId: string;
  /** The active pool; absent reads the Default pool, as the walk does. */
  poolId?: string;
}): boolean {
  const { cfg, store, provider, modelId, poolId } = params;
  if (!store?.profiles) {
    return false;
  }
  const declines = (profileId: string): boolean =>
    !virtualAccountServesModel(store.profiles[profileId], modelId) ||
    accountListsModel(profileId, modelId) === false ||
    isModelRefusedByAccount({ provider, modelId, profileId });
  // Most installs have no account that declines anything, and this runs on every route.
  if (!Object.keys(store.profiles).some(declines)) {
    return false;
  }
  // The walk's own order: never an account outside the pool, off in Arc, paused, or used only when it is picked.
  const accounts = resolveAuthProfileOrder({
    ...(cfg ? { cfg } : {}),
    store,
    provider,
    ...(poolId ? { poolId } : {}),
    routableFor: "chat",
  });
  return accounts.length > 0 && accounts.every(declines);
}
