import type { PlayerOneConfig } from "../../config/config.js";
import { FailoverError } from "../failover-error.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { ensureVirtualAccountAdapterLoaded } from "../providers/virtual-account-adapter.js";
import {
  credentialExtensionState,
  EXTENSION_NOT_INSTALLED_ERROR_CODE,
  EXTENSION_STATE_UNREADABLE_ERROR_CODE,
  formatPinnedMissingExtensionRefusal,
  mayCredentialExtensionServe,
} from "./extension-ready.js";
import { isOverrideInActivePool } from "./named-account-off.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/**
 * The failure of a turn held to a picked account whose extension can't run it (`pinnedAccountMissingExtension`). An
 * extension list that can't be read may be readable at the next turn, so it isn't given as a permanent sign-in fault.
 */
export function pickedAccountExtensionFailure(
  credential: AuthProfileCredential,
  turn: { provider: string; model: string; profileId: string },
): FailoverError {
  const unreadable = credentialExtensionState(credential) === "unknown";
  return new FailoverError(formatPinnedMissingExtensionRefusal(credential), {
    reason: unreadable ? "no_usable_account" : "auth_permanent",
    code: unreadable ? EXTENSION_STATE_UNREADABLE_ERROR_CODE : EXTENSION_NOT_INSTALLED_ERROR_CODE,
    ...turn,
  });
}

/**
 * The failure of a turn whose picked account can't run now, for want of its extension or of a list that can be read.
 * Asked again after every wait, whatever account the turn was given and whoever placed it: no other pays in its place.
 * Undefined when the pick can run, or when the turn isn't on its provider or in its pool.
 */
export function pickedAccountUnableToServe(params: {
  store: AuthProfileStore;
  pickedAccountId: string | undefined;
  provider: string;
  model: string;
  poolId?: string;
  config?: PlayerOneConfig;
}): FailoverError | undefined {
  const { store, provider, model } = params;
  const profileId = params.pickedAccountId?.trim();
  const credential = profileId ? store.profiles?.[profileId] : undefined; // secret-scan-ok -- typed runtime value
  if (
    !profileId ||
    !credential ||
    normalizeProviderIdForAuth(credential.provider) !== normalizeProviderIdForAuth(provider) ||
    !isOverrideInActivePool(profileId, params.poolId)
  ) {
    return undefined;
  }
  if (isVirtualAccountCredential(credential)) {
    ensureVirtualAccountAdapterLoaded(credential.via.adapter, params.config);
  }
  return mayCredentialExtensionServe(credential)
    ? undefined
    : pickedAccountExtensionFailure(credential, { provider, model, profileId });
}
