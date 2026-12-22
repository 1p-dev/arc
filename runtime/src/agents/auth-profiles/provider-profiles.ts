import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { AuthProfileStore } from "./types.js";

export function dedupeProfileIds(profileIds: string[]): string[] {
  return [...new Set(profileIds)];
}

/**
 * List every stored profile id belonging to `provider` (after auth-provider
 * normalization).
 *
 * Kept in a pure leaf with no vault or config dependency so `model-selection.ts`
 * and `order.ts` (both reached from `config/io.ts`) can read it without
 * pulling `profiles.ts -> vault/oauth-credentials.ts -> vault/runtime.ts ->
 * config/config.ts` into a circular import with `config/io.ts`.
 */
export function listProfilesForProvider(store: AuthProfileStore, provider: string): string[] {
  if (!store?.profiles || typeof store.profiles !== "object") {
    return [];
  }
  const providerKey = normalizeProviderIdForAuth(provider);
  return Object.entries(store.profiles)
    .filter(([, cred]) => Boolean(cred) && normalizeProviderIdForAuth(cred.provider) === providerKey)
    .map(([id]) => id);
}
