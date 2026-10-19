import { refreshProviderOAuthCredentialWithPlugin } from "../plugins/provider-runtime.runtime.js";
import { refreshAnthropicTokens } from "./anthropic-oauth-refresh.js";
import type { OAuthRefreshUpdate } from "./auth-profiles/profiles.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import { refreshChutesTokens } from "./chutes-oauth.js";
import { refreshGitHubCopilotTokens } from "./github-copilot-oauth-refresh.js";
import { refreshKimiCodingTokens } from "./kimi-coding-oauth-refresh.js";
import { refreshOpenAICodexTokens } from "./openai-codex-oauth-refresh.js";
import { isPiOAuthProviderId, refreshPiOAuthCredential } from "./pi-native-providers.js";
import type { RuntimeOwnedPiOAuthRefreshProvider } from "./pi-oauth-refresh-guard.js";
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
 * OpenRouter's OAuth sign-in yields a long-lived API key rather than a token
 * pair, so there is nothing to exchange: pi's own refresh returned the
 * credential as it was, and so does this, without a request.
 */
async function keepOpenRouterCredential(params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
}): Promise<OAuthRefreshUpdate> {
  const { access, refresh, expires } = params.credential;
  return { access, refresh, expires };
}

/**
 * The refresh exchanges the runtime makes itself (#452, #14). Each reads the
 * token endpoint's status and error code off its own response, which is the
 * evidence the terminal-or-transient classifier decides on. The key type makes
 * every provider pi-oauth-refresh-guard.ts keeps away from pi's own refresh
 * carry a handler here, so the guard can never strand a credential.
 */
const runtimeOAuthRefreshHandlers: Record<RuntimeOwnedPiOAuthRefreshProvider | "chutes", RuntimeOAuthRefreshHandler> = {
  anthropic: refreshAnthropicTokens,
  chutes: refreshChutesTokens,
  "openai-codex": refreshOpenAICodexTokens,
  "github-copilot": refreshGitHubCopilotTokens,
  "kimi-coding": refreshKimiCodingTokens,
  radius: refreshRadiusTokens,
  openrouter: keepOpenRouterCredential,
};

function runtimeOAuthRefreshHandler(provider: string): RuntimeOAuthRefreshHandler | undefined {
  return Object.hasOwn(runtimeOAuthRefreshHandlers, provider)
    ? runtimeOAuthRefreshHandlers[provider as keyof typeof runtimeOAuthRefreshHandlers]
    : undefined;
}

/**
 * One runtime-owned dispatch point for provider refresh-token exchange.
 *
 * A provider plugin's own refresh hook wins, then the runtime's own exchanges,
 * then pi for the providers neither owns. Callers own only refresh intent and
 * persistence policy.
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

  if (isPiOAuthProviderId(credential.provider)) {
    const native = await refreshPiOAuthCredential(credential.provider, credential);
    if (native) {
      return native.newCredentials;
    }
  }

  throw new ProviderOAuthRefreshNotSupportedError(credential.provider);
}
