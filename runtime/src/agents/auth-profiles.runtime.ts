import {
  ensureAuthProfileStore as ensureAuthProfileStoreImpl,
  getAuthStoreLoadError as getAuthStoreLoadErrorImpl,
} from "./auth-profiles.js";

type EnsureAuthProfileStore = typeof import("./auth-profiles.js").ensureAuthProfileStore;
type GetAuthStoreLoadError = typeof import("./auth-profiles.js").getAuthStoreLoadError;

export function ensureAuthProfileStore(
  ...args: Parameters<EnsureAuthProfileStore>
): ReturnType<EnsureAuthProfileStore> {
  return ensureAuthProfileStoreImpl(...args);
}

export function getAuthStoreLoadError(...args: Parameters<GetAuthStoreLoadError>): ReturnType<GetAuthStoreLoadError> {
  return getAuthStoreLoadErrorImpl(...args);
}
