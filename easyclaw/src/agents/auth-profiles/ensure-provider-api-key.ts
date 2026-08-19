import { normalizeProviderIdForAuth } from "../provider-id.js";
import { updateAuthProfileStoreWithLock } from "./store.js";

export type EnsureProviderApiKeyProfileResult =
  | { status: "already_present"; profileId: string }
  | { status: "created"; profileId: string }
  | { status: "missing_key" }
  | { status: "profile_id_conflict"; profileId: string }
  | { status: "store_unavailable" };

/**
 * Atomically ensure that one provider has an auth profile before a caller
 * removes a redundant inline config credential.
 *
 * This is deliberately add-only: an existing provider profile wins, and an
 * occupied default id is never overwritten. Omitting `key` makes the operation
 * an atomic presence check, which lets migrations strip env placeholders only
 * when another durable profile already exists.
 */
export async function ensureProviderApiKeyProfileWithLock(params: {
  provider: string;
  key?: string;
  agentDir?: string;
}): Promise<EnsureProviderApiKeyProfileResult> {
  const provider = params.provider.trim();
  const normalizedProvider = normalizeProviderIdForAuth(provider);
  if (!normalizedProvider) {
    return { status: "missing_key" };
  }

  let updaterRan = false;
  let result: EnsureProviderApiKeyProfileResult = { status: "store_unavailable" };

  const updatedStore = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    loadMode: "canonical-no-external-sync",
    updater: (store) => {
      updaterRan = true;
      const existing = Object.entries(store.profiles).find(
        ([, credential]) => normalizeProviderIdForAuth(credential.provider) === normalizedProvider,
      );
      if (existing) {
        result = { status: "already_present", profileId: existing[0] };
        return false;
      }

      if (!params.key) {
        result = { status: "missing_key" };
        return false;
      }

      const profileId = `${provider}:default`;
      if (store.profiles[profileId]) {
        result = { status: "profile_id_conflict", profileId };
        return false;
      }

      store.profiles[profileId] = {
        type: "api_key",
        provider,
        key: params.key,
      };
      result = { status: "created", profileId };
      return true;
    },
  });

  return updatedStore && updaterRan ? result : { status: "store_unavailable" };
}
