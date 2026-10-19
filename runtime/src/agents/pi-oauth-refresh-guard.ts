import type { Api, Provider } from "@earendil-works/pi-ai";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("agents/pi-oauth-refresh-guard");

/**
 * The pi OAuth providers whose refresh the runtime owns (#14). Each one has a
 * handler in provider-oauth-refresh.ts, which reads the token endpoint's status
 * and error code off its own response, so pi's `auth.oauth.refresh` must never
 * run for them.
 *
 * pi can still reach it on its own: `Models.getAuth` refreshes an expired OAuth
 * credential it finds in its in-memory credential store, and compaction asks
 * for auth that way (`getApiKeyAndHeaders`). A refresh there would also be
 * wrong on its face, because it rotates the provider's refresh token without
 * writing the result back to auth-profiles, which leaves the canonical store
 * holding a spent token. So every pi provider object the runtime hands out has
 * that method replaced for the providers listed here.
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

/** pi tried to refresh a credential whose refresh the runtime owns. */
export class PiOAuthRefreshRefusedError extends Error {
  readonly provider: string;

  constructor(provider: string) {
    super(`pi may not refresh ${provider} OAuth credentials; the runtime owns that exchange`);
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
  const oauth = provider.auth.oauth;
  if (!oauth || !isRuntimeOwnedPiOAuthRefresh(providerId)) {
    return provider;
  }
  const refuse = async (): Promise<never> => {
    // pi wraps this in its own ModelsError and several of its callers swallow
    // that (compaction falls back to "no API key"), so the refusal is logged
    // here, where it is decided.
    log.warn("pi asked to refresh a runtime-owned OAuth credential; refused", {
      evt: PI_OAUTH_REFRESH_REFUSED_EVENT,
      provider: providerId,
    });
    throw new PiOAuthRefreshRefusedError(providerId);
  };
  return { ...provider, auth: { ...provider.auth, oauth: { ...oauth, refresh: refuse } } };
}
