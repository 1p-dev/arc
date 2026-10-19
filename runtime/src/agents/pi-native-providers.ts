import type { Api, OAuthCredentials, Provider } from "@earendil-works/pi-ai";
import type { RadiusProviderFactory } from "@earendil-works/pi-coding-agent/core/model-runtime";
import { guardPiOAuthRefresh, refusePiOAuthRefresh } from "./pi-oauth-refresh-guard.js";

export const PI_OAUTH_PROVIDER_IDS = [
  "anthropic",
  "github-copilot",
  "kimi-coding",
  "openai-codex",
  "openrouter",
  "radius",
  "xai",
] as const;

export type PiOAuthProviderId = (typeof PI_OAUTH_PROVIDER_IDS)[number];

const oauthProviderIds = new Set<string>(PI_OAUTH_PROVIDER_IDS);
// Since #14 the runtime makes every other provider's refresh exchange itself
// and pi's own refresh refuses them (pi-oauth-refresh-guard.ts), so only xAI
// can reach refreshPiOAuthCredential, and only when no xai plugin hook claims
// it. xAI rotates its refresh token.
const rotatingOAuthProviderIds = new Set<string>(["xai"]);

class ConsumedPiOAuthRefreshCredentialError extends Error {
  readonly oauthRefreshCredentialConsumed = true;

  constructor(provider: string, cause: unknown) {
    super(`${provider} OAuth token refresh returned an unusable successful response`, { cause });
    this.name = "ConsumedPiOAuthRefreshCredentialError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Pi's OAuth flows parse the token response internally, so the caller cannot
 * otherwise distinguish a pre-response network error from a malformed 2xx
 * that may already have consumed a rotating refresh credential.
 */
function isConsumedPiOAuthRefreshError(provider: string, error: unknown): boolean {
  const message = errorMessage(error);
  switch (provider) {
    case "xai":
      return (
        /Invalid xAI OAuth response field/i.test(message) ||
        /xAI OAuth returned invalid JSON \(HTTP 2\d\d\)/i.test(message)
      );
    default:
      return false;
  }
}

function hasUsablePiOAuthRefreshResult(
  credential: OAuthCredentials, // secret-scan-ok: type-only credential shape
): boolean {
  if (
    typeof credential.access !== "string" ||
    !credential.access.trim() ||
    typeof credential.expires !== "number" ||
    !Number.isFinite(credential.expires) ||
    credential.expires <= Date.now()
  ) {
    return false;
  }
  return typeof credential.refresh === "string" && credential.refresh.trim().length > 0;
}

type NativeProviderLoader = () => Promise<Provider>;

const nativeProviderLoaders: Record<PiOAuthProviderId, NativeProviderLoader> = {
  anthropic: async () => (await import("@earendil-works/pi-ai/providers/anthropic")).anthropicProvider(),
  "github-copilot": async () =>
    (await import("@earendil-works/pi-ai/providers/github-copilot")).githubCopilotProvider(),
  "kimi-coding": async () => (await import("@earendil-works/pi-ai/providers/kimi-coding")).kimiCodingProvider(),
  "openai-codex": async () => (await import("@earendil-works/pi-ai/providers/openai-codex")).openaiCodexProvider(),
  openrouter: async () => (await import("@earendil-works/pi-ai/providers/openrouter")).openrouterProvider(),
  radius: async () => (await import("@earendil-works/pi-ai/providers/radius")).radiusProvider(),
  xai: async () => (await import("@earendil-works/pi-ai/providers/xai")).xaiProvider(),
};

const providerPromises = new Map<PiOAuthProviderId, Promise<Provider>>();

let runtimeProvidersPromise: Promise<readonly Provider[]> | undefined;

function withoutNativeModelRows<TApi extends Api>(provider: Provider<TApi>): Provider<TApi> {
  // The runtime model registry is handed these objects, so this is also where
  // pi loses the ability to refresh any OAuth credential, xAI's included (#14).
  return refusePiOAuthRefresh(provider.id, { ...provider, getModels: () => [] });
}

export function loadPiNativeRuntimeProviders(): Promise<readonly Provider[]> {
  runtimeProvidersPromise ??= Promise.all([
    import("@earendil-works/pi-ai/providers/anthropic").then(({ anthropicProvider }) =>
      withoutNativeModelRows(anthropicProvider()),
    ),
    import("@earendil-works/pi-ai/providers/openai").then(({ openaiProvider }) =>
      withoutNativeModelRows(openaiProvider()),
    ),
    import("@earendil-works/pi-ai/providers/openai-codex").then(({ openaiCodexProvider }) =>
      withoutNativeModelRows(openaiCodexProvider()),
    ),
    import("@earendil-works/pi-ai/providers/xai").then(({ xaiProvider }) => withoutNativeModelRows(xaiProvider())),
    import("@earendil-works/pi-ai/providers/google").then(({ googleProvider }) =>
      withoutNativeModelRows(googleProvider()),
    ),
  ]);
  return runtimeProvidersPromise;
}

let radiusProviderFactoryPromise: Promise<RadiusProviderFactory> | undefined;

/**
 * pi's model runtime builds a Radius provider for every models.json entry with
 * `oauth: "radius"` through this factory (configureRadiusProviders), and its
 * default, pi's own radiusProvider, keeps pi's refresh. Every provider built
 * here refuses it, as the native providers do (#14), whatever id the entry has.
 */
export function loadPiRadiusProviderFactory(): Promise<RadiusProviderFactory> {
  radiusProviderFactoryPromise ??= import("@earendil-works/pi-ai/providers/radius").then(
    ({ radiusProvider }) =>
      (options) =>
        refusePiOAuthRefresh(options.id ?? "radius", radiusProvider(options)),
  );
  return radiusProviderFactoryPromise;
}

export function isPiOAuthProviderId(provider: string): provider is PiOAuthProviderId {
  return oauthProviderIds.has(provider);
}

export async function loadPiNativeOAuthProvider(provider: string): Promise<Provider | undefined> {
  if (!isPiOAuthProviderId(provider)) {
    return undefined;
  }
  let pending = providerPromises.get(provider);
  if (!pending) {
    pending = nativeProviderLoaders[provider]().then((loaded) => guardPiOAuthRefresh(provider, loaded));
    providerPromises.set(provider, pending);
  }
  try {
    return await pending;
  } catch {
    providerPromises.delete(provider);
    return undefined;
  }
}

export async function refreshPiOAuthCredential(
  provider: string,
  credentials: OAuthCredentials, // secret-scan-ok: type annotation only
): Promise<{
  apiKey: /* secret-scan-ok: type-only API key field */ string;
  newCredentials: /* secret-scan-ok: type-only credential field */ OAuthCredentials;
} | null> {
  const nativeProvider = await loadPiNativeOAuthProvider(provider);
  if (!nativeProvider) {
    throw new Error(`${provider} OAuth refresh provider could not be loaded`);
  }
  const flow = nativeProvider?.auth.oauth;
  if (!flow) {
    throw new Error(`${provider} OAuth refresh handler could not be loaded`);
  }
  let refreshed: OAuthCredentials;
  try {
    refreshed = await flow.refresh({ ...credentials, type: "oauth" });
  } catch (error) {
    // No pi adapter carries refresh evidence any more (#14): a failure here is
    // classified from its own typed fields, and otherwise reads as transient.
    if (isConsumedPiOAuthRefreshError(provider, error)) {
      throw new ConsumedPiOAuthRefreshCredentialError(provider, error);
    }
    throw error;
  }
  // RFC 6749 allows a refresh response to omit refresh_token when the current
  // token remains valid; retaining the existing token avoids a false sign-out.
  if (refreshed.refresh === undefined && credentials.refresh.trim()) {
    refreshed = { ...refreshed, refresh: credentials.refresh };
  }
  if (!hasUsablePiOAuthRefreshResult(refreshed)) {
    const invalidResult = new Error(`${provider} OAuth refresh returned invalid credentials`);
    if (rotatingOAuthProviderIds.has(provider)) {
      throw new ConsumedPiOAuthRefreshCredentialError(provider, invalidResult);
    }
    throw invalidResult;
  }
  const { type: _type, ...newCredentials } = refreshed;
  // The token endpoint response is the persistence authority. Do not run a
  // second credential-derivation step after a rotating refresh: if that step
  // throws, the provider may already have invalidated the only old refresh
  // token and the caller would have no fresh credential left to save. Every
  // provider in PI_OAUTH_PROVIDER_IDS dispatches with the refreshed access
  // token (flows that add headers/baseUrl do so again at request setup).
  return { apiKey: refreshed.access, newCredentials }; // secret-scan-ok: runtime refresh result
}

export const __testing = {
  isConsumedPiOAuthRefreshError,
};
