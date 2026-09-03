import { refreshProviderOAuthCredentialWithPlugin } from "../plugins/provider-runtime.runtime.js";
import { refreshAnthropicTokens } from "./anthropic-oauth-refresh.js";
import type { OAuthRefreshUpdate } from "./auth-profiles/profiles.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import { refreshChutesTokens } from "./chutes-oauth.js";
import { isPiOAuthProviderId, refreshPiOAuthCredential } from "./pi-native-providers.js";

export class ProviderOAuthRefreshNotSupportedError extends Error {
  readonly code = "refresh_not_supported";

  constructor(provider: string) {
    super(`OAuth refresh is not supported for provider ${provider}`);
    this.name = "ProviderOAuthRefreshNotSupportedError";
  }
}

/**
 * One runtime-owned dispatch point for provider refresh-token exchange.
 *
 * Provider plugins and Pi own their HTTP protocol details. Callers own only
 * refresh intent and persistence policy.
 */
export async function exchangeProviderOAuthCredential(params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
  signal?: AbortSignal;
}): Promise<OAuthRefreshUpdate> {
  const credential = structuredClone(params.credential); // secret-scan-ok: isolated provider input
  const pluginRefreshed = await refreshProviderOAuthCredentialWithPlugin({
    provider: credential.provider,
    context: credential,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (pluginRefreshed) {
    return pluginRefreshed;
  }

  // Anthropic exchanges at our own seam (#452): the classifier needs the
  // endpoint's status and error code, and owning the request is what removed
  // the dependency on the pi-ai dist patch for this provider.
  if (credential.provider === "anthropic") {
    return await refreshAnthropicTokens({
      credential,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  }

  if (credential.provider === "chutes") {
    return await refreshChutesTokens({
      credential,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  }

  if (isPiOAuthProviderId(credential.provider)) {
    const native = await refreshPiOAuthCredential(credential.provider, credential);
    if (native) {
      return native.newCredentials;
    }
  }

  throw new ProviderOAuthRefreshNotSupportedError(credential.provider);
}
