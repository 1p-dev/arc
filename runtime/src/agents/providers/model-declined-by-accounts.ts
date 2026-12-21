/**
 * Whether every account that could serve a provider's model declines it: a router's synced account that does not list
 * it, a per-key router whose last good list lacks it, or an account that refused it within the refusal memo's window.
 * Only what an account offers is read. Limits, cooldowns and paused models are not refusals, and stay the walk's.
 */

import { isModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import { accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import { isManagedInfrastructureCredential } from "../auth-profiles/credential-state.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isProfileDisabledUpstream, virtualAccountServesModel } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { accountListsModel } from "./router-account-lists.js";

export function everyAccountDeclinesModel(params: {
  store: AuthProfileStore | null;
  provider: string;
  modelId: string;
  /** The active pool's accounts; absent when no pool applies. */
  accountIds?: readonly string[];
}): boolean {
  const { store, provider, modelId, accountIds } = params;
  if (!store?.profiles) {
    return false;
  }
  const wanted = normalizeProviderIdForAuth(provider);
  const accounts = Object.entries(store.profiles).filter(
    ([profileId, credential]) =>
      credential.type !== "machine" &&
      normalizeProviderIdForAuth(credential.provider) === wanted &&
      !isManagedInfrastructureCredential(credential) &&
      (accountIds === undefined || accountIds.includes(profileId)) &&
      accountUseRefusal(store, profileId) === undefined &&
      !isProfileDisabledUpstream(store, profileId),
  );
  return (
    accounts.length > 0 &&
    accounts.every(
      ([profileId, credential]) =>
        !virtualAccountServesModel(credential, modelId) ||
        accountListsModel(profileId, modelId) === false ||
        isModelRefusedByAccount({ provider, modelId, profileId }),
    )
  );
}
