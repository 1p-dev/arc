import type { Api, Provider } from "@earendil-works/pi-ai";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("agents/pi-oauth-refresh-guard");

/**
 * The pi OAuth providers whose refresh the runtime owns (#14). Each one has a
 * handler in provider-oauth-refresh.ts, which reads the token endpoint's status
 * and error code off its own response, so pi's `auth.oauth.refresh` must never
 * run for them: the provider loader the dispatcher's pi fallback uses refuses
 * it (guardPiOAuthRefresh).
 *
 * pi's model registry is stricter still, for every OAuth provider, these and
 * xAI (whose refresh the xai plugin owns) alike (refusePiOAuthRefresh).
 * `Models.getAuth` refreshes an expired OAuth credential it finds in its
 * in-memory credential store, and compaction asks for auth that way
 * (`getApiKeyAndHeaders`). Such a refresh rotates the provider's refresh token
 * without writing the result back to auth-profiles, which leaves the canonical
 * store holding a spent token, whoever owns the provider's refresh.
 */
export const RUNTIME_OWNED_PI_OAUTH_REFRESH_PROVIDERS = [
  "anthropic",
  "openai-codex",
  "github-copilot",
  "kimi-coding",
  "radius",
  "openrouter",
] as const;

export type RuntimeOwnedPiOAuthRefreshProvider = (typeof RUNTIME_OWNED_PI_OAUTH_REFRESH_PROVIDERS)[number];

const runtimeOwned = new Set<string>(RUNTIME_OWNED_PI_OAUTH_REFRESH_PROVIDERS);

export function isRuntimeOwnedPiOAuthRefresh(provider: string): provider is RuntimeOwnedPiOAuthRefreshProvider {
  return runtimeOwned.has(provider);
}

/** Exported event name, so a log sweep or a test matches it exactly. */
export const PI_OAUTH_REFRESH_REFUSED_EVENT = "pi-oauth-refresh-refused";

/** pi tried to refresh a credential whose refresh Player One owns. */
export class PiOAuthRefreshRefusedError extends Error {
  readonly provider: string;

  constructor(provider: string) {
    super(`pi may not refresh ${provider} OAuth credentials; Player One owns that exchange`);
    this.name = "PiOAuthRefreshRefusedError";
    this.provider = provider;
  }
}

/**
 * The same provider with `auth.oauth.refresh` replaced by a refusal when the
 * runtime owns that provider's refresh. Login and `toAuth` are untouched.
 * `providerId` is the id the caller loaded the provider under, so the decision
 * never rests on what the loaded module says about itself.
 */
export function guardPiOAuthRefresh<TApi extends Api>(providerId: string, provider: Provider<TApi>): Provider<TApi> {
  return isRuntimeOwnedPiOAuthRefresh(providerId) ? refusePiOAuthRefresh(providerId, provider) : provider;
}

/**
 * The same provider with `auth.oauth.refresh` replaced by a refusal, whoever
 * owns its refresh: for the provider objects pi's model registry is given.
 */
export function refusePiOAuthRefresh<TApi extends Api>(providerId: string, provider: Provider<TApi>): Provider<TApi> {
  const oauth = provider.auth.oauth;
  if (!oauth) {
    return provider;
  }
  const refuse = async (): Promise<never> => {
    // pi wraps this in its own ModelsError and several of its callers swallow
    // that (compaction falls back to "no API key"), so the refusal is logged
    // here, where it is decided.
    log.warn("pi asked to refresh an OAuth credential Player One owns; refused", {
      evt: PI_OAUTH_REFRESH_REFUSED_EVENT,
      provider: providerId,
    });
    throw new PiOAuthRefreshRefusedError(providerId);
  };
  return { ...provider, auth: { ...provider.auth, oauth: { ...oauth, refresh: refuse } } };
}
