import type { Api, OAuthCredentials, Provider } from "@earendil-works/pi-ai";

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

type NativeProviderLoader = () => Promise<Provider<Api>>;

const nativeProviderLoaders: Record<PiOAuthProviderId, NativeProviderLoader> = {
  anthropic: async () =>
    (await import("@earendil-works/pi-ai/providers/anthropic")).anthropicProvider(),
  "github-copilot": async () =>
    (await import("@earendil-works/pi-ai/providers/github-copilot")).githubCopilotProvider(),
  "kimi-coding": async () =>
    (await import("@earendil-works/pi-ai/providers/kimi-coding")).kimiCodingProvider(),
  "openai-codex": async () =>
    (await import("@earendil-works/pi-ai/providers/openai-codex")).openaiCodexProvider(),
  openrouter: async () =>
    (await import("@earendil-works/pi-ai/providers/openrouter")).openrouterProvider(),
  radius: async () => (await import("@earendil-works/pi-ai/providers/radius")).radiusProvider(),
  xai: async () => (await import("@earendil-works/pi-ai/providers/xai")).xaiProvider(),
};

const providerPromises = new Map<PiOAuthProviderId, Promise<Provider<Api>>>();

let runtimeProvidersPromise: Promise<readonly Provider<Api>[]> | undefined;

function withoutNativeModelRows<TApi extends Api>(provider: Provider<TApi>): Provider<TApi> {
  return { ...provider, getModels: () => [] };
}

export function loadPiNativeRuntimeProviders(): Promise<readonly Provider<Api>[]> {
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
    import("@earendil-works/pi-ai/providers/xai").then(({ xaiProvider }) =>
      withoutNativeModelRows(xaiProvider()),
    ),
    import("@earendil-works/pi-ai/providers/google").then(({ googleProvider }) =>
      withoutNativeModelRows(googleProvider()),
    ),
  ]);
  return runtimeProvidersPromise;
}

export function isPiOAuthProviderId(provider: string): provider is PiOAuthProviderId {
  return oauthProviderIds.has(provider);
}

export async function loadPiNativeOAuthProvider(
  provider: string,
): Promise<Provider<Api> | undefined> {
  if (!isPiOAuthProviderId(provider)) {
    return undefined;
  }
  let pending = providerPromises.get(provider);
  if (!pending) {
    pending = nativeProviderLoaders[provider]();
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
  const flow = nativeProvider?.auth.oauth;
  if (!flow) {
    return null;
  }
  const refreshed = await flow.refresh({ ...credentials, type: "oauth" });
  const auth = await flow.toAuth(refreshed);
  const { type: _type, ...newCredentials } = refreshed;
  return { apiKey: auth.apiKey ?? refreshed.access, newCredentials }; // secret-scan-ok: runtime refresh result
}
