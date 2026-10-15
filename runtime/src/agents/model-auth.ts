import path from "node:path";
import { type Api, type Model } from "@earendil-works/pi-ai";
import { formatCliCommand } from "../cli/command-format.js";
import { getRuntimeConfigSourceSnapshot, type PlayerOneConfig } from "../config/config.js";
import type { ModelProviderAuthMode, ModelProviderConfig } from "../config/types.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import { getShellEnvAppliedKeys } from "../infra/shell-env.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { buildProviderMissingAuthMessageWithPlugin } from "../plugins/provider-runtime.js";
import { resolveOwningPluginIdsForProvider } from "../plugins/providers.js";
import { normalizeOptionalSecretInput, normalizeSecretInput } from "../utils/normalize-secret-input.js";
import { isVaultNativeInstallation } from "../vault/installation-profile.js";
import { isVaultCutoverCredential } from "../vault/migration/cutover-marker.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import {
  AMAZON_BEDROCK_PROVIDER_ID,
  BedrockEndpointRefusedError,
  bedrockRegionFromBaseUrl,
  isBedrockConverseApi,
} from "./amazon-bedrock-region.js";
import {
  type AuthProfileStore,
  ensureAuthProfileStore,
  getAuthStoreLoadError,
  listProfilesForProvider,
  resolveApiKeyForProfile,
  resolveAuthProfileOrder,
  resolveAuthStorePathForDisplay,
} from "./auth-profiles.js";
import { AWS_BEARER_TOKEN_ENV, bedrockHostCredentialsEnabled, detectAwsCredentialSource } from "./aws-credentials.js";
import { resolveEnvApiKey } from "./model-auth-env.js";
import {
  CUSTOM_LOCAL_AUTH_MARKER,
  isKnownEnvApiKeyMarker,
  isNonSecretApiKeyMarker,
  OLLAMA_LOCAL_AUTH_MARKER,
} from "./model-auth-markers.js";
import { normalizeProviderId } from "./model-selection.js";
import {
  TEST_HARNESS_API_KEY,
  TEST_HARNESS_PROVIDER_ID,
  isTestHarnessProviderEnabled,
} from "./test-harness/catalog.js";

export { ensureAuthProfileStore, resolveAuthProfileOrder } from "./auth-profiles.js";

const log = createSubsystemLogger("model-auth");

function resolveEnvCredentialMode(source: string): "api-key" | "oauth" | "token" {
  const upper = source.toUpperCase();
  // A Bedrock API key is an API key, whatever its variable is called.
  if (upper.includes(AWS_BEARER_TOKEN_ENV)) {
    return "api-key";
  }
  if (upper.includes("OAUTH_TOKEN")) {
    return "oauth";
  }
  return upper.includes("TOKEN") ? "token" : "api-key";
}

function resolveProviderConfig(cfg: PlayerOneConfig | undefined, provider: string): ModelProviderConfig | undefined {
  const providers = cfg?.models?.providers ?? {};
  const direct = providers[provider] as ModelProviderConfig | undefined;
  if (direct) {
    return direct;
  }
  const normalized = normalizeProviderId(provider);
  if (normalized === provider) {
    const matched = Object.entries(providers).find(([key]) => normalizeProviderId(key) === normalized);
    return matched?.[1];
  }
  return (
    (providers[normalized] as ModelProviderConfig | undefined) ??
    Object.entries(providers).find(([key]) => normalizeProviderId(key) === normalized)?.[1]
  );
}

function describeUnresolvedProviderApiKeyRef(cfg: PlayerOneConfig | undefined, provider: string): string | undefined {
  const runtimeSource = getRuntimeConfigSourceSnapshot();
  const sourceConfig = resolveProviderConfig(runtimeSource ?? undefined, provider) ? (runtimeSource ?? undefined) : cfg;
  const sourceProvider = resolveProviderConfig(sourceConfig, provider);
  const ref = coerceSecretRef(sourceProvider?.apiKey, sourceConfig?.secrets?.defaults);
  if (!ref) {
    return undefined;
  }
  if (ref.source === "env") {
    return `Configured API key environment variable "${ref.id}" is missing or empty.`;
  }
  return `Configured API key secret reference "${ref.source}:${ref.provider}:${ref.id}" is unresolved.`;
}

export function getCustomProviderApiKey(cfg: PlayerOneConfig | undefined, provider: string): string | undefined {
  const entry = resolveProviderConfig(cfg, provider);
  return normalizeOptionalSecretInput(entry?.apiKey);
}

type ResolvedCustomProviderApiKey = {
  apiKey: string;
  source: string;
};

export function resolveUsableCustomProviderApiKey(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  env?: NodeJS.ProcessEnv;
}): ResolvedCustomProviderApiKey | null {
  const customKey = getCustomProviderApiKey(params.cfg, params.provider);
  if (!customKey) {
    return null;
  }
  if (!isNonSecretApiKeyMarker(customKey)) {
    return { apiKey: customKey, source: "models.json" };
  }
  // A marker naming a platform credential (an older models.json can carry
  // "GOOGLE_API_KEY" or "GROQ_API_KEY") never reads the platform's key.
  if (!isKnownEnvApiKeyMarker(customKey) || isPlatformCredentialEnvironmentKey(customKey)) {
    return null;
  }
  const envValue = normalizeOptionalSecretInput((params.env ?? process.env)[customKey]);
  if (!envValue) {
    return null;
  }
  const applied = new Set(getShellEnvAppliedKeys());
  return {
    apiKey: envValue,
    source: resolveEnvSourceLabel({
      applied,
      envVars: [customKey],
      label: `${customKey} (models.json marker)`,
    }),
  };
}

export function hasUsableCustomProviderApiKey(
  cfg: PlayerOneConfig | undefined,
  provider: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  return Boolean(resolveUsableCustomProviderApiKey({ cfg, provider, env }));
}

/**
 * Cheap availability check: does `provider` have SOME static credential source
 * (env var, inline config key, keyless local/aws-sdk auth, or an auth
 * profile)? Unlike resolveApiKeyForProvider this never refreshes OAuth tokens,
 * never prompts a keychain, and only consults the auth-profile store when an
 * agentDir is provided -- callers without one (tool factories, tests) stay
 * env/config-only and deterministic. "Has auth" is not "auth works": a
 * present-but-broken profile still counts here; real resolution decides at
 * request time. Note profiles are matched by this provider id, so e.g. Codex
 * OAuth (stored under "openai-codex") correctly does NOT count as auth for
 * "openai".
 */
export function hasStaticProviderAuth(params: { provider: string; cfg?: PlayerOneConfig; agentDir?: string }): boolean {
  if (params.provider === TEST_HARNESS_PROVIDER_ID && isTestHarnessProviderEnabled()) {
    return true;
  }
  const authOverride = resolveProviderAuthOverride(params.cfg, params.provider);
  if (authOverride === "aws-sdk") {
    return true;
  }
  if (resolveProviderEnvApiKey(params.provider, params.cfg)?.apiKey) {
    return true;
  }
  if (resolveUsableCustomProviderApiKey({ cfg: params.cfg, provider: params.provider })) {
    return true;
  }
  // Keyless-but-usable providers: local custom connections (llama.cpp, vLLM,
  // LocalAI, ollama) synthesize an auth marker instead of needing a key.
  if (resolveSyntheticLocalProviderAuth({ cfg: params.cfg, provider: params.provider })) {
    return true;
  }
  if (authOverride === undefined && hasBedrockHostAuth(params.provider, params.cfg)) {
    return true;
  }
  const agentDir = params.agentDir?.trim();
  if (!agentDir) {
    return false;
  }
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  return listProfilesForProvider(store, params.provider).length > 0;
}

function resolveProviderAuthOverride(
  cfg: PlayerOneConfig | undefined,
  provider: string,
): ModelProviderAuthMode | undefined {
  const entry = resolveProviderConfig(cfg, provider);
  const auth = entry?.auth;
  if (auth === "api-key" || auth === "aws-sdk" || auth === "oauth" || auth === "token") {
    return auth;
  }
  return undefined;
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "[::1]" ||
      host === "[::ffff:7f00:1]" ||
      host === "[::ffff:127.0.0.1]"
    );
  } catch {
    return false;
  }
}

function hasExplicitProviderApiKeyConfig(providerConfig: ModelProviderConfig): boolean {
  return (
    normalizeOptionalSecretInput(providerConfig.apiKey) !== undefined || coerceSecretRef(providerConfig.apiKey) !== null
  );
}

function isCustomLocalProviderConfig(providerConfig: ModelProviderConfig): boolean {
  return (
    typeof providerConfig.baseUrl === "string" &&
    providerConfig.baseUrl.trim().length > 0 &&
    typeof providerConfig.api === "string" &&
    providerConfig.api.trim().length > 0 &&
    Array.isArray(providerConfig.models) &&
    providerConfig.models.length > 0
  );
}

function resolveSyntheticLocalProviderAuth(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
}): ResolvedProviderAuth | null {
  const providerConfig = resolveProviderConfig(params.cfg, params.provider);
  if (!providerConfig) {
    return null;
  }

  const hasApiConfig =
    Boolean(providerConfig.api?.trim()) ||
    Boolean(providerConfig.baseUrl?.trim()) ||
    (Array.isArray(providerConfig.models) && providerConfig.models.length > 0);
  if (!hasApiConfig) {
    return null;
  }

  const normalizedProvider = normalizeProviderId(params.provider);
  if (normalizedProvider === "ollama") {
    return {
      apiKey: OLLAMA_LOCAL_AUTH_MARKER,
      source: "models.providers.ollama (synthetic local key)",
      mode: "api-key",
    };
  }

  const authOverride = resolveProviderAuthOverride(params.cfg, params.provider);
  if (authOverride && authOverride !== "api-key") {
    return null;
  }
  if (!isCustomLocalProviderConfig(providerConfig)) {
    return null;
  }
  if (hasExplicitProviderApiKeyConfig(providerConfig)) {
    return null;
  }

  // Custom providers pointing at a local server (e.g. llama.cpp, vLLM, LocalAI)
  // typically don't require auth. Synthesize a local key so the auth resolver
  // doesn't reject them when the user left the API key blank during setup.
  if (providerConfig.baseUrl && isLocalBaseUrl(providerConfig.baseUrl)) {
    return {
      apiKey: CUSTOM_LOCAL_AUTH_MARKER,
      source: `models.providers.${params.provider} (synthetic local key)`,
      mode: "api-key",
    };
  }

  return null;
}

function resolveEnvSourceLabel(params: { applied: Set<string>; envVars: string[]; label: string }): string {
  const shellApplied = params.envVars.some((envVar) => params.applied.has(envVar));
  const prefix = shellApplied ? "shell env: " : "env: ";
  return `${prefix}${params.label}`;
}

function resolveAwsSdkAuthInfo(): { mode: "aws-sdk"; source: string } {
  const detected = detectAwsCredentialSource(process.env);
  if (!detected) {
    return { mode: "aws-sdk", source: "aws-sdk default chain" };
  }
  return {
    mode: "aws-sdk",
    source: resolveEnvSourceLabel({
      applied: new Set(getShellEnvAppliedKeys()),
      envVars: [...detected.envVars],
      label: detected.label,
    }),
  };
}

/**
 * The provider's key from the environment, except Amazon Bedrock's
 * AWS_BEARER_TOKEN_BEDROCK when `models.bedrockDiscovery.enabled: false` turns
 * the host's own AWS credentials off: that variable is one of them
 * (aws-credentials.ts), so it is off with the rest.
 */
function resolveProviderEnvApiKey(provider: string, cfg: PlayerOneConfig | undefined) {
  if (normalizeProviderId(provider) === "amazon-bedrock" && !bedrockHostCredentialsEnabled(cfg)) {
    return null;
  }
  return resolveEnvApiKey(provider);
}

/**
 * Amazon Bedrock's ambient fallback: the host's own AWS credentials
 * (aws-credentials.ts), when no profile or key answered first. Not a blanket
 * yes: a host with no credential and no opt-in has no Bedrock auth.
 */
function hasBedrockHostAuth(provider: string, cfg: PlayerOneConfig | undefined): boolean {
  return normalizeProviderId(provider) === "amazon-bedrock" && bedrockHostCredentialsEnabled(cfg);
}

export type ResolvedProviderAuth = {
  apiKey?: string;
  profileId?: string;
  source: string;
  mode: "api-key" | "oauth" | "token" | "aws-sdk";
  environmentFallbacksDisabled?: true;
};

export function hasVaultCutoverForProvider(
  store: AuthProfileStore,
  provider: string,
  options: { vaultNative?: boolean } = {},
): boolean {
  const vaultNative = options.vaultNative ?? isVaultNativeInstallation();
  return listProfilesForProvider(store, provider).some((profileId) => {
    const credential = store.profiles[profileId]; // secret-scan-ok
    if (!isVaultCutoverCredential(credential)) {
      return false;
    }
    return (
      vaultNative ||
      credential?.metadata?.vaultCutoverMode === "secure" ||
      credential?.metadata?.vaultManaged === "provider-link-v2" ||
      credential?.metadata?.vaultManaged === "auth-profile-write-v1"
    );
  });
}

// THE ONE PATH (auth side). CREDENTIALS resolve here, SEPARATELY from the model
// registry: model resolution (model.ts / pi-model-discovery.ts) decides WHAT to
// run from curated-models.ts + the providers store; this decides HOW to
// authenticate it (auth-profiles -> env -> inline -> synthetic/aws). The curated
// registration uses an inert key precisely because real auth is layered here.
// A connection's credential lives in auth-profiles, never in curated-models.ts.
export async function resolveApiKeyForProvider(params: {
  provider: string;
  cfg?: PlayerOneConfig;
  profileId?: string;
  preferredProfile?: string;
  store?: AuthProfileStore;
  agentDir?: string;
  /** Skip extension-owned diagnostics for hard runtime trust boundaries. */
  allowProviderPlugins?: boolean;
  /** Resolve only actual API-key credentials; never OAuth, tokens, ambient auth, or markers. */
  apiKeyOnly?: boolean;
}): Promise<ResolvedProviderAuth> {
  const { provider, cfg, profileId, preferredProfile } = params;
  if (provider === TEST_HARNESS_PROVIDER_ID && isTestHarnessProviderEnabled()) {
    return {
      apiKey: TEST_HARNESS_API_KEY, // secret-scan-ok: inert loopback fixture
      source: "env-gated Player One test harness",
      mode: "api-key",
    };
  }
  const store = params.store ?? ensureAuthProfileStore(params.agentDir);
  const vaultCutover = hasVaultCutoverForProvider(store, provider);
  const authOverride = resolveProviderAuthOverride(cfg, provider);
  if (params.apiKeyOnly && authOverride !== undefined && authOverride !== "api-key") {
    throw new Error(`Provider "${provider}" does not use an API-key credential.`);
  }

  if (profileId) {
    if (params.apiKeyOnly && store.profiles[profileId]?.type !== "api_key") {
      throw new Error(`Profile "${profileId}" is not an API-key credential.`);
    }
    const resolved = await resolveApiKeyForProfile({
      cfg,
      store,
      profileId,
      agentDir: params.agentDir,
    });
    if (!resolved) {
      throw new Error(`No credentials found for profile "${profileId}".`);
    }
    const mode = store.profiles[profileId]?.type;
    return {
      apiKey: resolved.apiKey,
      profileId,
      source: `profile:${profileId}`,
      mode: mode === "oauth" ? "oauth" : mode === "token" ? "token" : "api-key",
      ...(vaultCutover ? { environmentFallbacksDisabled: true as const } : {}),
    };
  }

  if (authOverride === "aws-sdk") {
    return resolveAwsSdkAuthInfo();
  }

  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    preferredProfile,
  });
  for (const candidate of order) {
    if (params.apiKeyOnly && store.profiles[candidate]?.type !== "api_key") {
      continue;
    }
    try {
      const resolved = await resolveApiKeyForProfile({
        cfg,
        store,
        profileId: candidate,
        agentDir: params.agentDir,
      });
      if (resolved) {
        const mode = store.profiles[candidate]?.type;
        return {
          apiKey: resolved.apiKey,
          profileId: candidate,
          source: `profile:${candidate}`,
          mode: mode === "oauth" ? "oauth" : mode === "token" ? "token" : "api-key",
          ...(vaultCutover ? { environmentFallbacksDisabled: true as const } : {}),
        };
      }
    } catch (err) {
      log.debug?.(`auth profile "${candidate}" failed for provider "${provider}": ${String(err)}`);
    }
  }

  if (!vaultCutover) {
    const envResolved = resolveProviderEnvApiKey(provider, cfg);
    if (
      envResolved &&
      (!params.apiKeyOnly || resolveEnvCredentialMode(envResolved.source) === "api-key") &&
      (!params.apiKeyOnly || !isNonSecretApiKeyMarker(envResolved.apiKey))
    ) {
      return {
        apiKey: envResolved.apiKey, // secret-scan-ok
        source: envResolved.source,
        mode: resolveEnvCredentialMode(envResolved.source),
      };
    }

    const customKey = resolveUsableCustomProviderApiKey({ cfg, provider });
    if (customKey && (!params.apiKeyOnly || resolveEnvCredentialMode(customKey.source) === "api-key")) {
      return { apiKey: customKey.apiKey, source: customKey.source, mode: "api-key" }; // secret-scan-ok
    }

    const syntheticLocalAuth = params.apiKeyOnly ? null : resolveSyntheticLocalProviderAuth({ cfg, provider });
    if (syntheticLocalAuth) {
      return syntheticLocalAuth;
    }

    if (!params.apiKeyOnly && authOverride === undefined && hasBedrockHostAuth(provider, cfg)) {
      return resolveAwsSdkAuthInfo();
    }
  }

  if (vaultCutover) {
    throw new Error(
      `Vault-backed credentials for provider "${provider}" are unavailable; legacy environment and inline fallbacks are disabled after cutover.`,
    );
  }

  // Nothing resolved from the auth store, env, inline config, or a local synth.
  // If the canonical auth store is present-but-unreadable, THAT -- not a missing
  // key -- is why. Surface the real (file/permission or corruption) cause so the
  // operator fixes the file instead of chasing a phantom per-provider "no key".
  // Note this only fires for providers with no env/inline fallback; providers
  // that resolve from an env var or inline config (e.g. google) are unaffected,
  // which is the point: a broken store fails only what truly depends on it.
  const authLoadError = getAuthStoreLoadError(params.agentDir);
  if (authLoadError) {
    throw new Error(
      [
        `Auth store unreadable at ${authLoadError.path} (${authLoadError.code}).`,
        `Provider "${provider}" has no env or inline key to fall back on and the credential store could not be read,`,
        `so its API key cannot be loaded. This is a file/permission or corruption problem, not a missing key --`,
        `the file was left untouched. Fix it (e.g. restore ownership/permissions) and reload the gateway.`,
      ].join(" "),
    );
  }

  if (params.allowProviderPlugins !== false) {
    const providerConfig = resolveProviderConfig(cfg, provider);
    const hasInlineConfiguredModels = Array.isArray(providerConfig?.models) && providerConfig.models.length > 0;
    const owningPluginIds = !hasInlineConfiguredModels
      ? resolveOwningPluginIdsForProvider({
          provider,
          config: cfg,
        })
      : undefined;
    if (owningPluginIds?.length) {
      const pluginMissingAuthMessage = buildProviderMissingAuthMessageWithPlugin({
        provider,
        config: cfg,
        context: {
          config: cfg,
          agentDir: params.agentDir,
          env: process.env,
          provider,
          listProfileIds: (providerId) => listProfilesForProvider(store, providerId),
        },
      });
      if (pluginMissingAuthMessage) {
        throw new Error(pluginMissingAuthMessage);
      }
    }
  }

  const authStorePath = resolveAuthStorePathForDisplay(params.agentDir);
  const resolvedAgentDir = path.dirname(authStorePath);
  const configuredRefProblem = describeUnresolvedProviderApiKeyRef(cfg, provider);
  throw new Error(
    [
      `No API key found for provider "${provider}".`,
      ...(configuredRefProblem ? [configuredRefProblem] : []),
      `Auth store: ${authStorePath} (agentDir: ${resolvedAgentDir}).`,
      `Configure auth for this agent (${formatCliCommand("1p agents add <id>")}) or copy auth-profiles.json from the main agentDir.`,
    ].join(" "),
  );
}

export type ModelAuthMode = "api-key" | "oauth" | "token" | "mixed" | "aws-sdk" | "unknown";

export { resolveEnvApiKey } from "./model-auth-env.js";
export type { EnvApiKeyResult } from "./model-auth-env.js";

export function resolveModelAuthMode(
  provider?: string,
  cfg?: PlayerOneConfig,
  store?: AuthProfileStore,
): ModelAuthMode | undefined {
  const resolved = provider?.trim();
  if (!resolved) {
    return undefined;
  }

  if (resolved === TEST_HARNESS_PROVIDER_ID && isTestHarnessProviderEnabled()) {
    return "api-key";
  }

  const authOverride = resolveProviderAuthOverride(cfg, resolved);
  if (authOverride !== undefined) {
    return authOverride;
  }

  const authStore = store ?? ensureAuthProfileStore();
  const profiles = listProfilesForProvider(authStore, resolved);
  if (profiles.length > 0) {
    const modes = new Set(
      profiles
        .map((id) => authStore.profiles[id]?.type)
        .filter((mode): mode is "api_key" | "oauth" | "token" => Boolean(mode)),
    );
    const distinct = ["oauth", "token", "api_key"].filter((k) => modes.has(k as "oauth" | "token" | "api_key"));
    if (distinct.length >= 2) {
      return "mixed";
    }
    if (modes.has("oauth")) {
      return "oauth";
    }
    if (modes.has("token")) {
      return "token";
    }
    if (modes.has("api_key")) {
      return "api-key";
    }
  }

  const envKey = resolveProviderEnvApiKey(resolved, cfg);
  if (envKey?.apiKey) {
    return resolveEnvCredentialMode(envKey.source);
  }

  if (authOverride === undefined && hasBedrockHostAuth(resolved, cfg)) {
    return "aws-sdk";
  }

  if (hasUsableCustomProviderApiKey(cfg, resolved)) {
    return "api-key";
  }

  return "unknown";
}

export async function hasAvailableAuthForProvider(params: {
  provider: string;
  cfg?: PlayerOneConfig;
  preferredProfile?: string;
  store?: AuthProfileStore;
  agentDir?: string;
}): Promise<boolean> {
  const { provider, cfg, preferredProfile } = params;
  if (provider === TEST_HARNESS_PROVIDER_ID && isTestHarnessProviderEnabled()) {
    return true;
  }
  const store = params.store ?? ensureAuthProfileStore(params.agentDir);

  const authOverride = resolveProviderAuthOverride(cfg, provider);
  if (authOverride === "aws-sdk") {
    return true;
  }

  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    preferredProfile,
  });
  for (const candidate of order) {
    try {
      const resolved = await resolveApiKeyForProfile({
        cfg,
        store,
        profileId: candidate,
        agentDir: params.agentDir,
      });
      if (resolved) {
        return true;
      }
    } catch (err) {
      log.debug?.(`auth profile "${candidate}" failed for provider "${provider}": ${String(err)}`);
    }
  }

  if (!hasVaultCutoverForProvider(store, provider)) {
    if (resolveProviderEnvApiKey(provider, cfg)) {
      return true;
    }
    if (resolveUsableCustomProviderApiKey({ cfg, provider })) {
      return true;
    }
    if (resolveSyntheticLocalProviderAuth({ cfg, provider })) {
      return true;
    }
  }

  return authOverride === undefined && hasBedrockHostAuth(provider, cfg);
}

export async function getApiKeyForModel(params: {
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  profileId?: string;
  preferredProfile?: string;
  store?: AuthProfileStore;
  agentDir?: string;
  allowProviderPlugins?: boolean;
  apiKeyOnly?: boolean;
}): Promise<ResolvedProviderAuth> {
  const auth = await resolveApiKeyForProvider({
    provider: params.model.provider,
    cfg: params.cfg,
    profileId: params.profileId,
    preferredProfile: params.preferredProfile,
    store: params.store,
    agentDir: params.agentDir,
    allowProviderPlugins: params.allowProviderPlugins,
    apiKeyOnly: params.apiKeyOnly,
  });
  assertBedrockKeyDestination(params.model, auth);
  return auth;
}

/**
 * An Amazon Bedrock key (a stored connection's, AWS_BEARER_TOKEN_BEDROCK, or
 * an inline one) is handed out only for a model it can reach Bedrock on: the
 * Converse API (directly, or through a one-shot completion's shaped
 * registration over it) at a standard Bedrock runtime endpoint. The guard sits on the
 * credential, not the wire API, because a config block can give a Bedrock row
 * another API (`openai-completions` at a host of its choosing) and every
 * adapter sends its key to the model's baseUrl; the Converse shaper's own
 * check (bedrock-request-shape.ts) sees only Converse requests. Any alias of
 * the provider id (`bedrock`, `aws-bedrock`) resolves the same key, so it is
 * held to the same rule. A marker standing in for the host's AWS credentials
 * is not a key and passes.
 */
function assertBedrockKeyDestination(model: Model<Api>, auth: ResolvedProviderAuth): void {
  if (normalizeProviderId(model.provider) !== AMAZON_BEDROCK_PROVIDER_ID) {
    return;
  }
  const key = auth.apiKey;
  if (!key || isNonSecretApiKeyMarker(key.trim())) {
    return;
  }
  if (!isBedrockConverseApi(model.api)) {
    throw new BedrockEndpointRefusedError(
      model.baseUrl,
      `over ${JSON.stringify(model.api)}, since a Bedrock key goes only over Bedrock's Converse API`,
    );
  }
  if (!bedrockRegionFromBaseUrl(model.baseUrl)) {
    throw new BedrockEndpointRefusedError(model.baseUrl);
  }
}

export function requireApiKey(auth: ResolvedProviderAuth, provider: string): string {
  const key = normalizeSecretInput(auth.apiKey);
  if (key) {
    return key;
  }
  throw new Error(`No API key resolved for provider "${provider}" (auth mode: ${auth.mode}).`);
}

/**
 * The key a call sends, or undefined where the provider authenticates with
 * the host's AWS credentials (`aws-sdk` mode, Amazon Bedrock): pi-ai signs
 * that request itself, as an agent turn already does. Any other mode needs a
 * key, as `requireApiKey` says.
 */
export function requireApiKeyUnlessAwsSdk(auth: ResolvedProviderAuth, provider: string): string | undefined {
  if (auth.mode === "aws-sdk" && !normalizeSecretInput(auth.apiKey)) {
    return undefined;
  }
  return requireApiKey(auth, provider);
}

export function applyLocalNoAuthHeaderOverride<T extends Model<Api>>(
  model: T,
  auth: ResolvedProviderAuth | null | undefined,
): T {
  if (auth?.apiKey !== CUSTOM_LOCAL_AUTH_MARKER || model.api !== "openai-completions") {
    return model;
  }

  // OpenAI's SDK always generates Authorization from apiKey. Keep the non-secret
  // placeholder so construction succeeds, then clear the header at request build
  // time for local servers that intentionally do not require auth.
  const headers = {
    ...model.headers,
    Authorization: null,
  } as unknown as Record<string, string>;

  return {
    ...model,
    headers,
  };
}
