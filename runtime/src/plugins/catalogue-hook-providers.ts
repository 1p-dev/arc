/**
 * Curated-catalogue hook providers, and the one place that separates
 * "declares providers" from "owns a connectable provider type".
 *
 * player-one-models registers one entry per curated provider through the provider
 * channel, but each entry carries only a `suppressBuiltInModel` hook for a
 * provider ANOTHER plugin owns. They have no auth methods, nothing dispatches
 * to them, and the providers catalogue RPC already skips them for that reason.
 *
 * Its manifest declares them all the same, deliberately: the loader force-adds
 * a BUNDLED plugin whose manifest declares providers, and that is what lets the
 * curated catalogues prune with no `plugins.allow` entry (pinned in
 * bundled-provider-allowlist.test.ts). So the loader's selection is right to
 * include player-one-models and the provider CONTRACT registry is right to exclude
 * it: there is no provider there to hold to the contract.
 */
export const CATALOGUE_HOOK_PROVIDER_ID_PREFIX = "player-one-curated-";

export function isCatalogueHookProviderId(providerId: string): boolean {
  return providerId.trim().startsWith(CATALOGUE_HOOK_PROVIDER_ID_PREFIX);
}

export function ownsConnectableProviderType(providerIds: readonly string[]): boolean {
  return providerIds.some((providerId) => !isCatalogueHookProviderId(providerId));
}
