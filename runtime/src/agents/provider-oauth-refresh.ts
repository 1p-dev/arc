import { refreshProviderOAuthCredentialWithPlugin } from "../plugins/provider-runtime.runtime.js";
import type { OAuthRefreshUpdate } from "./auth-profiles/profiles.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import { isPiOAuthProviderId, refreshPiOAuthCredential } from "./pi-native-providers.js";
import { isRuntimeOwnedPiOAuthRefresh } from "./pi-oauth-refresh-guard.js";
import { refreshRadiusTokens } from "./radius-oauth-refresh.js";

export class ProviderOAuthRefreshNotSupportedError extends Error {
  readonly code = "refresh_not_supported";

  constructor(provider: string) {
    super(`OAuth refresh is not supported for provider ${provider}`);
    this.name = "ProviderOAuthRefreshNotSupportedError";
  }
}

type RuntimeOAuthRefreshHandler = (params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
  signal?: AbortSignal;
}) => Promise<OAuthRefreshUpdate>;

/**
 * Core refresh handlers kept only for providers that have no provider extension
 * (`radius`). Every provider with an extension (`anthropic`, `openai-codex`,
 * `github-copilot`, `kimi-coding`, `chutes`, `openrouter`, `xai`,
 * `google-gemini-cli`) owns its refresh exchange on `ProviderPlugin.refreshOAuth`.
 */
const runtimeOAuthRefreshHandlers: Record<"radius", RuntimeOAuthRefreshHandler> = {
  radius: refreshRadiusTokens,
};

function runtimeOAuthRefreshHandler(provider: string): RuntimeOAuthRefreshHandler | undefined {
  return Object.hasOwn(runtimeOAuthRefreshHandlers, provider)
    ? runtimeOAuthRefreshHandlers[provider as keyof typeof runtimeOAuthRefreshHandlers]
    : undefined;
}

/**
 * One runtime-owned dispatch point for provider refresh-token exchange.
 *
 * A provider plugin's own `refreshOAuth` hook wins, then the core fallback for
 * extensionless providers (`radius`), then pi only for providers not guarded
 * away from pi's own refresh (`pi-oauth-refresh-guard.ts`). Callers own only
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

  const handler = runtimeOAuthRefreshHandler(credential.provider);
  if (handler) {
    return await handler({
      credential,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  }

  if (isPiOAuthProviderId(credential.provider) && !isRuntimeOwnedPiOAuthRefresh(credential.provider)) {
    const native = await refreshPiOAuthCredential(credential.provider, credential);
    if (native) {
      return native.newCredentials;
    }
  }

  throw new ProviderOAuthRefreshNotSupportedError(credential.provider);
}
