import { normalizeProviderId, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";
import { MOONSHOT_BASE_URL } from "./provider-catalog.js";

export const MOONSHOT_PROVIDER_ID = "moonshot";

function normalizedBaseUrl(baseUrl: string | undefined): string {
  const candidate = baseUrl?.trim() || MOONSHOT_BASE_URL;
  try {
    const url = new URL(candidate);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch {
    return candidate;
  }
}

/**
 * The Moonshot connection in `models.providers` (the providers store reaches it
 * through the config overlay). `ambiguous` when two entries for the provider
 * name different hosts, so no reader can tell which platform a key belongs to.
 */
export function resolveConfiguredMoonshotProvider(configProviders: Record<string, ModelProviderConfig> | undefined): {
  ambiguous: boolean;
  provider?: ModelProviderConfig;
} {
  if (!configProviders) {
    return { ambiguous: false };
  }
  const matches = Object.entries(configProviders).filter(([id]) => normalizeProviderId(id) === MOONSHOT_PROVIDER_ID);
  if (new Set(matches.map(([, provider]) => normalizedBaseUrl(provider.baseUrl))).size > 1) {
    return { ambiguous: true };
  }
  return {
    ambiguous: false,
    provider: matches.find(([id]) => id === MOONSHOT_PROVIDER_ID)?.[1] ?? matches[0]?.[1],
  };
}
