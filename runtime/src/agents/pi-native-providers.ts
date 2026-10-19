import type { Api, OAuthCredentials, Provider } from "@earendil-works/pi-ai";
import {
  isTerminalPiOAuthRefreshFailureMetadata,
  readPiOAuthRefreshFailureMetadata,
  type PiOAuthRefreshFailureMetadata,
} from "./pi-oauth-refresh-failure.js";
import { guardPiOAuthRefresh } from "./pi-oauth-refresh-guard.js";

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
const rotatingOAuthProviderIds = new Set<string>(["anthropic", "kimi-coding", "openai-codex", "radius", "xai"]);

class ConsumedPiOAuthRefreshCredentialError extends Error {
  readonly oauthRefreshCredentialConsumed = true;

  constructor(provider: string, cause: unknown) {
    super(`${provider} OAuth token refresh returned an unusable successful response`, { cause });
    this.name = "ConsumedPiOAuthRefreshCredentialError";
  }
}

class RejectedPiOAuthRefreshCredentialError extends Error {
  readonly oauthRefreshCredentialRejected = true;
  readonly oauthRefreshStage: PiOAuthRefreshFailureMetadata["stage"];
  readonly status?: number;
  readonly oauthErrorCode?: string;

  constructor(provider: string, cause: unknown, metadata: PiOAuthRefreshFailureMetadata) {
    super(`${provider} OAuth refresh credential was rejected`, { cause });
    this.name = "RejectedPiOAuthRefreshCredentialError";
    this.oauthRefreshStage = metadata.stage;
    if (metadata.status !== undefined) {
      this.status = metadata.status;
    }
    if (metadata.oauthErrorCode !== undefined) {
      this.oauthErrorCode = metadata.oauthErrorCode;
    }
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
  const metadata = readPiOAuthRefreshFailureMetadata(error);
  if (metadata?.stage === "credential_exchange" && metadata.response === "invalid_success") {
    return rotatingOAuthProviderIds.has(provider);
  }
  const message = errorMessage(error);
  switch (provider) {
    case "openai-codex":
      return error instanceof SyntaxError || /OpenAI Codex token refresh response missing fields/i.test(message);
    case "xai":
      return (
        /Invalid xAI OAuth response field/i.test(message) ||
        /xAI OAuth returned invalid JSON \(HTTP 2\d\d\)/i.test(message)
      );
    default:
      return false;
  }
}

function rejectedPiOAuthRefreshCredentialMetadata(
  _provider: string,
  error: unknown,
): PiOAuthRefreshFailureMetadata | undefined {
  const metadata = readPiOAuthRefreshFailureMetadata(error);
  return metadata && isTerminalPiOAuthRefreshFailureMetadata(metadata) ? metadata : undefined;
}

function isRejectedPiOAuthRefreshCredential(provider: string, error: unknown): boolean {
  return rejectedPiOAuthRefreshCredentialMetadata(provider, error) !== undefined;
}

function hasUsablePiOAuthRefreshResult(
  provider: string,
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
  // OpenRouter OAuth yields a long-lived API key rather than a refresh token.
  return provider === "openrouter" || (typeof credential.refresh === "string" && credential.refresh.trim().length > 0);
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
  // pi loses the ability to refresh a credential the runtime owns (#14).
  return guardPiOAuthRefresh(provider.id, { ...provider, getModels: () => [] });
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
    const rejection = rejectedPiOAuthRefreshCredentialMetadata(provider, error);
    if (rejection) {
      throw new RejectedPiOAuthRefreshCredentialError(provider, error, rejection);
    }
    if (isConsumedPiOAuthRefreshError(provider, error)) {
      throw new ConsumedPiOAuthRefreshCredentialError(provider, error);
    }
    throw error;
  }
  // RFC 6749 allows a refresh response to omit refresh_token when the current
  // token remains valid. Pi's Radius adapter currently exposes that omission
  // as `undefined`; retaining the existing token avoids a false sign-out.
  if (refreshed.refresh === undefined && credentials.refresh.trim()) {
    refreshed = { ...refreshed, refresh: credentials.refresh };
  }
  if (!hasUsablePiOAuthRefreshResult(provider, refreshed)) {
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
  isRejectedPiOAuthRefreshCredential,
  readPiOAuthRefreshFailureMetadata,
};
