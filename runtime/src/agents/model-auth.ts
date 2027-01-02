import path from "node:path";
import { type Api, type Model } from "@earendil-works/pi-ai";
import type { AccountKind } from "../canon/account-kind.js";
import type { RoutableKind } from "../canon/account-routability.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import { providerExtensionInstalledState } from "../canon/provider-extension-installed.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelProviderAuthMode, ModelProviderConfig } from "../config/types.js";
import { getShellEnvAppliedKeys } from "../infra/shell-env.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { buildProviderMissingAuthMessageWithPlugin } from "../plugins/provider-runtime.js";
import {
  isProviderCatalogWithoutAuthFromManifests,
  resolveMissingAuthMessagePluginScope,
} from "../plugins/providers.js";
import { normalizeSecretInput } from "../utils/normalize-secret-input.js";
import { isVaultNativeInstallation } from "../vault/installation-profile.js";
import { isVaultCutoverCredential } from "../vault/migration/cutover-marker.js";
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
  resolveAuthProfileOrderForUse,
  resolveAuthStorePathForDisplay,
} from "./auth-profiles.js";
import {
  accountUseRefusal,
  accountUseRefusalMessage,
  accountUseSubject,
  firstTurnRefusalOf,
} from "./auth-profiles/account-use-refusal.js";
import { isManagedInfrastructureCredential } from "./auth-profiles/credential-state.js";
import {
  formatMissingExtensionError,
  isAbsentDirectSubscriptionProfile,
  isCredentialExtensionInstalled,
  mayCredentialExtensionServe,
  signInModeOfCredential,
} from "./auth-profiles/extension-ready.js";
import { accountOffMessage } from "./auth-profiles/named-account-off.js";
import {
  AccountKeptOutError,
  type AccountUse,
  accountKindOfStoredProfile,
  isKeylessStoredProfile,
  onlyWhenPickedMessage,
} from "./auth-profiles/routability.js";
import {
  isVirtualAccountDisabledUpstream,
  virtualAccountServesModel,
  virtualProfilesNotServingModel,
} from "./auth-profiles/virtual-account-fields.js";
import { bedrockHostCredentialsEnabled, detectAwsCredentialSource } from "./aws-credentials.js";
import { FailoverError } from "./failover-error.js";
import { fixtureProviderPassesPoolFence } from "./fixture-pool-fence.js";
import { resolveHostCloudCredential } from "./host-cloud-credentials.js";
import { CUSTOM_LOCAL_AUTH_MARKER, isNonSecretApiKeyMarker, OLLAMA_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "./model-selection.js";
import { mayServePlanRow } from "./providers/player-one-plan-in-use.js";
import { describeProviderNotInPool } from "./providers/provider-access-message.js";
import { accountListsModel } from "./providers/router-account-lists.js";
import { assertSignInDestination } from "./providers/sign-in-destination.js";
import { switchedOffRouterOf } from "./providers/switched-off.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  isHardPoolFenceId,
  isPoolListFenced,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "./routing/pools-store.js";
import {
  formatRemovedPinnedAccountRefusal,
  REMOVED_ACCOUNT_ERROR_CODE,
  removedDirectAccountRecordIfSingleStore,
} from "./routing/removed-account-refusal.js";
import {
  TEST_HARNESS_API_KEY,
  TEST_HARNESS_PROVIDER_ID,
  isTestHarnessProviderEnabled,
} from "./test-harness/catalog.js";
import {
  OUTSIDE_ANY_TURN,
  type TurnContextInput,
  effectiveTurnUseContext,
  poolIdOfCall,
  refusalMayNameAccounts,
} from "./turn-use-scope.js";

export { ensureAuthProfileStore, resolveAuthProfileOrder } from "./auth-profiles.js";
export { AccountKeptOutError } from "./auth-profiles/routability.js";

const log = createSubsystemLogger("model-auth");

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

/**
 * Cheap availability check: does `provider` have SOME credential source chat
 * dispatch would use (an auth profile, keyless local or host cloud auth)? An
 * environment key or an inline config key is never one (operator, 2026-11-12:
 * a provider key in the environment is never used to call a provider, and
 * neither is an inline key in the config; plan one-provider-connection, phase
 * 7). Unlike resolveApiKeyForProvider this never refreshes OAuth tokens, never
 * prompts a keychain, and only consults the auth-profile store when an
 * agentDir is provided -- callers without one (tool factories, tests) see only
 * the keyless sources. "Has auth" is not "auth works": a present-but-broken
 * profile still counts here; real resolution decides at request time. Note
 * profiles are matched by this provider id, so e.g. Codex OAuth (stored under
 * "openai-codex") correctly does NOT count as auth for "openai".
 */
export function hasStaticProviderAuth(params: { provider: string; cfg?: PlayerOneConfig; agentDir?: string }): boolean {
  if (params.provider === TEST_HARNESS_PROVIDER_ID && isTestHarnessProviderEnabled()) {
    return true;
  }
  const authOverride = resolveProviderAuthOverride(params.cfg, params.provider);
  if (authOverride === "aws-sdk") {
    return true;
  }
  if (resolveHostCloudCredential(params.provider)) {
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
  return listProfilesForProvider(store, params.provider).some((id) => {
    const cred = store.profiles[id];
    return Boolean(cred) && !isManagedInfrastructureCredential(cred) && isCredentialExtensionInstalled(cred);
  });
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
  if (isProviderCatalogWithoutAuthFromManifests({ provider: normalizedProvider, config: params.cfg })) {
    return {
      apiKey: normalizedProvider === "ollama" ? OLLAMA_LOCAL_AUTH_MARKER : CUSTOM_LOCAL_AUTH_MARKER, // secret-scan-ok: synthetic local auth marker
      source: `models.providers.${normalizedProvider} (synthetic local key)`,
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
 * Amazon Bedrock's ambient fallback: the host's own AWS credentials
 * (aws-credentials.ts), when no profile answered first. Not a blanket yes: a
 * host with no credential and no opt-in has no Bedrock auth. Player One reads
 * none of them: pi-ai's Bedrock adapter takes them from the AWS SDK's chain
 * in `aws-sdk` mode. `AWS_BEARER_TOKEN_BEDROCK` is not among them (operator,
 * 2026-11-13: a key in the environment is only imported), and no Bedrock
 * request carries it. An extension list that can't be read (`"unknown"`) is no
 * yes: nobody picked the host's account, so it pays only for an extension known
 * to be installed.
 */
function hasBedrockHostAuth(provider: string, cfg: PlayerOneConfig | undefined): boolean {
  return (
    normalizeProviderId(provider) === "amazon-bedrock" &&
    providerExtensionInstalledState("amazon-bedrock") === "installed" &&
    bedrockHostCredentialsEnabled(cfg)
  );
}

export type ResolvedProviderAuth = {
  apiKey?: string;
  profileId?: string;
  source: string;
  mode: "api-key" | "oauth" | "token" | "aws-sdk";
  /** Canonical billing kind of the resolved account, independent of transport mode. */
  accountKind?: AccountKind;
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
// authenticate it: the provider's connection (its auth profiles), then, with no
// key at all, a keyless local server's synthetic marker or the host's own cloud
// identity (Vertex ADC, Bedrock's AWS chain). An environment key or an inline
// config key is never read (operator, 2026-11-12; plan one-provider-connection,
// phase 7): the Accounts page imports an environment key with one click, which
// makes it a connection. The curated registration uses an inert key precisely
// because real auth is layered here. A connection's credential lives in
// auth-profiles, never in curated-models.ts.
export async function resolveApiKeyForProvider(params: {
  provider: string;
  /** Optional model id; when set, derived router accounts that do not serve it are skipped. */
  modelId?: string;
  cfg?: PlayerOneConfig;
  profileId?: string;
  preferredProfile?: string;
  store?: AuthProfileStore;
  agentDir?: string;
  /** Skip extension-owned diagnostics for hard runtime trust boundaries. */
  allowProviderPlugins?: boolean;
  /** Resolve only actual API-key credentials; never OAuth, tokens, ambient auth, or markers. */
  apiKeyOnly?: boolean;
  /**
   * The kind of use that is choosing the account by itself: an account kept
   * out of automatic use for it is not picked (canon/account-routability.ts).
   * Ignored when `profileId` names the account.
   */
  routableFor?: RoutableKind;
  /**
   * Hard payer-affinity allowlist of profile IDs permitted for this call.
   * When provided, credentials outside this list and env/host fallbacks are never used.
   */
  allowedProfiles?: readonly string[];
  /** `AuthProfileOrderParams.allowedInOrder`. */
  allowedInOrder?: boolean;
  /**
   * Optional active account pool ID (D-1203). When set to a non-default or unreadable pool,
   * restricts credential resolution strictly to accounts in that pool with zero env/host fallback.
   */
  poolId?: string;
  /**
   * Explicit harness account list already authorized by the caller (e.g., customized legacy harness lists).
   * When provided alongside `profileId`, validates membership against this list rather than Default Pool.
   */
  listed?: readonly string[];
  /**
   * Who chose the provider, with `routableFor` (`AccountUse`). Every kind but
   * chat is `automatic` unless the caller says otherwise, the safe answer:
   * with no account the kind may use by itself it throws
   * `AccountKeptOutError` rather than hand over a kept-out key (Frank,
   * 2026-11-14). A call that names the model passes `on-purpose`; one that
   * runs a model the operator allowed passes `allowed`, which takes a kept-out
   * account only if it cannot bill (Frank, 2026-11-16). Chat's picks leave it unset: each sits behind
   * the router's and the walk's own judging, and a pin or an allowed model on
   * a kept-out account must still find its key there.
   */
  use?: AccountUse;
  /**
   * The turn the key is for (`agents/turn-use-scope.ts`): an account its switches keep from it is not used. Joined with
   * the run's own scope, never wider. `OUTSIDE_ANY_TURN` for a caller outside any turn, named in the guard.
   */
  turnContext?: TurnContextInput;
  /** Refuse platform-managed infrastructure credentials (always on for chat and `getApiKeyForModel`). */
  excludeManagedInfrastructure?: boolean;
  /** With `profileId`: only that account's own sign-in may answer (`resolveApiKeyForProfile`), as for a test of it. */
  exactProfile?: boolean;
  /** `AuthProfileOrderParams.keepSwitchedOffRouters`: for the inference endpoints, whose account walk refuses it. */
  keepSwitchedOffRouters?: boolean;
  /**
   * An account the owner turned off gives no key, not as the last one left either, nor when `keepSwitchedOffRouters`
   * keeps it in the order.
   */
  skipTurnedOff?: boolean;
}): Promise<ResolvedProviderAuth> {
  const { provider, cfg, profileId, preferredProfile } = params;
  // The turn the key is for, on every path (T-1207): what the caller passed joined with the run's scope, else an
  // unknown turn. No context is never no check.
  const turnContext = effectiveTurnUseContext(params.turnContext);
  // The pool the key is for: the caller's own, else the one the turn pays from (`TurnUseContext.poolId`), so a side call
  // that names an account of its chat's pool is not judged against Default Pool. Default is no id here (it reads as
  // none, as ever), and a caller outside any turn that names no pool stays on the operator's own reading.
  const turnPoolId =
    params.turnContext === OUTSIDE_ANY_TURN || !isHardPoolFenceId(turnContext.poolId) ? undefined : turnContext.poolId;
  const poolId = params.poolId?.trim() || turnPoolId;
  const excludeManagedInfrastructure = params.excludeManagedInfrastructure === true || params.routableFor === "chat";
  if (provider === TEST_HARNESS_PROVIDER_ID && isTestHarnessProviderEnabled()) {
    return {
      apiKey: TEST_HARNESS_API_KEY, // secret-scan-ok: inert loopback fixture
      source: "env-gated Player One test harness",
      mode: "api-key",
    };
  }
  const store = params.store ?? ensureAuthProfileStore(params.agentDir);
  const providerAuthKey = normalizeProviderIdForAuth(provider);

  // Red-Alert 3 (D-1205 Choice #3): an explicit profileId whose extension or
  // virtual-account adapter is unmounted MUST fail closed immediately instead
  // of failing `explicitProfileInPool` and silently spilling onto another
  // profile (such as a paid API key on the same shared provider ID).
  if (profileId) {
    const explicitCred = store.profiles?.[profileId];
    if (excludeManagedInfrastructure && explicitCred && isManagedInfrastructureCredential(explicitCred)) {
      throw new FailoverError(
        `Profile "${profileId}" is a platform-managed infrastructure credential and cannot be used for chat or model inference.`,
        {
          reason: "auth",
          provider,
          profileId,
          ...(params.modelId ? { model: params.modelId } : {}),
        },
      );
    }
    // The backstop of Use in Arc (T-1206, review of #1020): an account its switches refuse gets no key when a call
    // names it, whoever names it (side jobs, the spoken-reply summary, image understanding, Test). The order and the
    // verdict already leave it out; this is where a path that skips them still meets the one decider. It sits here and
    // not in resolveApiKeyForProfile, so the router's own discovery and management reads keep the router connection's
    // key while that connection reads off because an account behind it is.
    // With the turn's context, the switches for unattended work and other people's use answer too (step 7).
    const useRefusal = explicitCred ? accountUseRefusal(store, profileId, turnContext) : undefined;
    if (useRefusal) {
      throw new FailoverError(accountUseRefusalMessage(store, profileId, useRefusal, turnContext), {
        reason: "no_usable_account",
        code: useRefusal,
        provider,
        profileId,
        ...(params.modelId ? { model: params.modelId } : {}),
      });
    }
    if (explicitCred && isVirtualAccountDisabledUpstream(explicitCred)) {
      const pausedMessage = refusalMayNameAccounts(turnContext)
        ? `${accountUseSubject(store, profileId)} is paused in its router.`
        : "This account is paused in its router.";
      throw new FailoverError(pausedMessage, {
        reason: "no_usable_account",
        code: "disabled_upstream",
        provider,
        profileId,
        ...(params.modelId ? { model: params.modelId } : {}),
      });
    }
    // Behind a switched-off router: no key, whoever names the account. A test or a discovery, outside any turn, may ask.
    if (params.turnContext !== OUTSIDE_ANY_TURN && switchedOffRouterOf(store, profileId) !== undefined) {
      throw new FailoverError(accountOffMessage(store, { profileId, code: "router_switched_off" }, turnContext), {
        reason: "no_usable_account",
        code: "router_switched_off",
        provider,
        profileId,
        ...(params.modelId ? { model: params.modelId } : {}),
      });
    }
    if (explicitCred && !mayCredentialExtensionServe(explicitCred)) {
      throw new FailoverError(formatMissingExtensionError(explicitCred), {
        reason: "auth",
        code: "extension_not_installed",
        provider,
        profileId,
        ...(params.modelId ? { model: params.modelId } : {}),
      });
    }
  }
  // Likewise, a request pinned via `preferredProfile` to a direct subscription
  // profile (`oauth`/`token`) whose subscription extension is unmounted must
  // never silently spill onto a paid `api_key` profile on the same provider.
  if (preferredProfile) {
    const preferredCred = store.profiles?.[preferredProfile];
    if (preferredCred && isAbsentDirectSubscriptionProfile(preferredCred, providerAuthKey)) {
      throw new FailoverError(formatMissingExtensionError(preferredCred), {
        reason: "auth",
        code: "extension_not_installed",
        provider,
        profileId: preferredProfile,
        ...(params.modelId ? { model: params.modelId } : {}),
      });
    }
  }

  const vaultCutover = hasVaultCutoverForProvider(store, provider);
  const authOverride = resolveProviderAuthOverride(cfg, provider);
  if (params.apiKeyOnly && authOverride !== undefined && authOverride !== "api-key") {
    throw new Error(`Provider "${provider}" does not use an API-key credential.`);
  }

  const hasHardPoolFence = isHardPoolFenceId(poolId);
  const explicitProfileAllowed =
    !params.allowedProfiles || (profileId ? params.allowedProfiles.includes(profileId) : false);
  const explicitProfileInPool = (() => {
    if (!profileId) {
      return true;
    }
    const effectivePoolId = poolId;
    // Operator account probes and model discovery pass an explicit profileId outside any turn
    // (`OUTSIDE_ANY_TURN`) with no poolId and no routableFor so an unplaced or named-pool account
    // can be tested or discovered directly.
    if (!effectivePoolId && params.turnContext === OUTSIDE_ANY_TURN && !params.routableFor) {
      return true;
    }
    if (!effectivePoolId && !isPoolListFenced(undefined)) {
      return true;
    }
    const poolOrder = resolveAuthProfileOrder({
      cfg,
      store,
      provider,
      ...(params.modelId ? { modelId: params.modelId } : {}),
      ...(params.listed !== undefined
        ? { listed: params.listed }
        : { poolId: effectivePoolId || DEFAULT_ACCOUNT_POOL_ID }),
      ...(params.allowedProfiles !== undefined ? { allowedProfiles: params.allowedProfiles } : {}),
      ...(params.routableFor ? { routableFor: params.routableFor, named: [profileId] } : {}),
      ...(params.use ? { use: params.use } : {}),
      turnContext,
      ...(excludeManagedInfrastructure ? { excludeManagedInfrastructure: true } : {}),
    });
    return poolOrder.includes(profileId);
  })();
  const explicitProfileNotServing =
    profileId && params.modelId
      ? !virtualAccountServesModel(store.profiles[profileId], params.modelId) ||
        accountListsModel(profileId, params.modelId) === false
      : false;

  if (profileId && !store.profiles[profileId]) {
    const removedRecord = removedDirectAccountRecordIfSingleStore(profileId, (id) => Boolean(store.profiles[id]));
    if (removedRecord) {
      throw new FailoverError(formatRemovedPinnedAccountRefusal(removedRecord), {
        reason: "no_usable_account",
        code: REMOVED_ACCOUNT_ERROR_CODE,
        provider,
        model: params.modelId,
        profileId,
      });
    }
  }

  if (profileId && explicitProfileAllowed && explicitProfileInPool && !explicitProfileNotServing) {
    if (params.apiKeyOnly && store.profiles[profileId]?.type !== "api_key") {
      throw new Error(`Profile "${profileId}" is not an API-key credential.`);
    }
    const resolved = await resolveApiKeyForProfile({
      cfg,
      store,
      profileId,
      agentDir: params.agentDir,
      ...(params.exactProfile ? { exactProfile: true } : {}),
    });
    if (!resolved) {
      throw new Error(`No credentials found for profile "${profileId}".`);
    }
    const mode = store.profiles[profileId]?.type;
    const accountKind = accountKindOfStoredProfile(store, profileId, params.modelId, provider);
    return {
      apiKey: resolved.apiKey,
      profileId,
      source: `profile:${profileId}`,
      mode: mode === "oauth" ? "oauth" : mode === "token" ? "token" : "api-key",
      ...(accountKind ? { accountKind } : {}),
    };
  }

  if (authOverride === "aws-sdk" && !hasHardPoolFence && params.allowedProfiles === undefined) {
    return resolveAwsSdkAuthInfo();
  }

  // With keys only, the order is narrowed to keys before the kind leaves out the kept-out accounts, so a call that
  // may use a kept-out key still finds it where the provider's routable account is a sign-in it cannot carry.
  const use = params.use ?? (params.routableFor && params.routableFor !== "chat" ? "automatic" : undefined);
  const { order, refused, onlyWhenPicked, poolFenced, storeUnavailableFenced } = resolveAuthProfileOrderForUse({
    cfg,
    store,
    provider,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    ...(poolId ? { poolId } : {}),
    preferredProfile:
      preferredProfile && (!params.allowedProfiles || params.allowedProfiles.includes(preferredProfile))
        ? preferredProfile
        : undefined,
    ...(params.allowedProfiles !== undefined ? { allowedProfiles: params.allowedProfiles } : {}),
    ...(params.allowedInOrder ? { allowedInOrder: true } : {}),
    ...(params.routableFor ? { routableFor: params.routableFor } : {}),
    ...(use ? { use } : {}),
    ...(params.apiKeyOnly ? { apiKeyOnly: true } : {}),
    ...(params.keepSwitchedOffRouters ? { keepSwitchedOffRouters: true } : {}),
    turnContext,
    ...(excludeManagedInfrastructure ? { excludeManagedInfrastructure: true } : {}),
  });
  // "Only when you pick it" is never a fallback (T-1207): refused before any key, with the plain reason.
  if (onlyWhenPicked) {
    throw new FailoverError(onlyWhenPickedMessage(store, onlyWhenPicked, turnContext), {
      reason: "no_usable_account",
      code: onlyWhenPicked.code,
      provider,
      ...(params.modelId ? { model: params.modelId } : {}),
    });
  }
  if (refused && params.routableFor) {
    throw new AccountKeptOutError(provider, params.routableFor);
  }
  if (order.length === 0) {
    // Every account the call could take is refused for this turn by its own switch (T-1207): refused, naming the
    // account and the one switch, never the keyless answer that follows (a host's cloud identity, a local marker).
    const turnRefused = firstTurnRefusalOf(
      store,
      params.allowedProfiles ?? listProfilesForProvider(store, provider),
      turnContext,
    );
    if (turnRefused) {
      throw new FailoverError(
        accountUseRefusalMessage(store, turnRefused.profileId, turnRefused.refusal, turnContext),
        {
          reason: "no_usable_account",
          code: turnRefused.refusal,
          provider,
          profileId: turnRefused.profileId,
          ...(params.modelId ? { model: params.modelId } : {}),
        },
      );
    }
  }
  const nonServing =
    params.modelId && order.length > 0
      ? new Set(
          virtualProfilesNotServingModel({
            profiles: store.profiles,
            profileIds: order,
            modelId: params.modelId,
          }),
        )
      : undefined;
  const servingOrder = nonServing && nonServing.size > 0 ? order.filter((id) => !nonServing.has(id)) : order;
  // The order already left out every account whose own list lacks the model (a per-key router): when that left none,
  // the same refusal names the model, rather than a missing key or another key of the provider.
  const providerProfiles = params.modelId && order.length === 0 ? listProfilesForProvider(store, provider) : [];
  const listedOut =
    providerProfiles.length > 0 &&
    providerProfiles.every(
      (id) =>
        accountListsModel(id, params.modelId) === false ||
        !virtualAccountServesModel(store.profiles[id], params.modelId),
    );
  if (params.modelId && (listedOut || (order.length > 0 && servingOrder.length === 0))) {
    throw new FailoverError(`No account on "${provider}" serves model "${params.modelId}".`, {
      reason: "model_unavailable_on_account",
      provider,
      model: params.modelId,
    });
  }
  const off = (id: string) => params.skipTurnedOff && isOperatorDisableActive(store.operatorDisabled?.[id], Date.now());
  for (const candidate of servingOrder.filter((id) => !off(id))) {
    try {
      const resolved = await resolveApiKeyForProfile({
        cfg,
        store,
        profileId: candidate,
        agentDir: params.agentDir,
      });
      if (resolved) {
        const mode = store.profiles[candidate]?.type;
        const accountKind = accountKindOfStoredProfile(store, candidate, params.modelId, provider);
        return {
          apiKey: resolved.apiKey,
          profileId: candidate,
          source: `profile:${candidate}`,
          mode: mode === "oauth" ? "oauth" : mode === "token" ? "token" : "api-key",
          ...(accountKind ? { accountKind } : {}),
        };
      }
    } catch (err) {
      log.debug?.(`auth profile "${candidate}" failed for provider "${provider}": ${String(err)}`);
    }
  }

  if (servingOrder.length === 0) {
    const scopedIds = params.allowedProfiles ?? listProfilesForProvider(store, provider);
    const absentId = scopedIds.find((id) => {
      const cred = store.profiles?.[id];
      return (
        Boolean(cred) &&
        normalizeProviderIdForAuth(cred.provider) === providerAuthKey &&
        !mayCredentialExtensionServe(cred)
      );
    });
    if (
      absentId &&
      (params.allowedProfiles !== undefined ||
        !listProfilesForProvider(store, provider).some((id) => mayCredentialExtensionServe(store.profiles[id])))
    ) {
      throw new FailoverError(formatMissingExtensionError(store.profiles[absentId]), {
        reason: "auth",
        code: "extension_not_installed",
        provider,
        profileId: absentId,
        ...(params.modelId ? { model: params.modelId } : {}),
      });
    }
  }

  // A fixture provider is passed over by the pool's fence (`fixture-pool-fence.ts`): with no stored account in the
  // pool's order it goes on to the keyless sources below, as it does unfenced. A stored credential under its id stays
  // out unless the pool's order holds it.
  if (
    params.allowedProfiles !== undefined ||
    ((hasHardPoolFence || poolFenced) && !fixtureProviderPassesPoolFence(provider, cfg))
  ) {
    throw new FailoverError(
      poolId === UNREADABLE_ACCOUNT_POOL_ID
        ? ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL
        : hasHardPoolFence || poolFenced
          ? describeProviderNotInPool({
              provider,
              poolId,
              routableFor: params.routableFor,
              outside: !refusalMayNameAccounts(turnContext),
            })
          : `No eligible allowed auth profile found for provider "${provider}".`,
      {
        reason: "auth",
        provider,
        ...(params.modelId ? { model: params.modelId } : {}),
      },
    );
  }

  if (vaultCutover) {
    throw new Error(`Vault-backed credentials for provider "${provider}" are unavailable.`);
  }

  if (!params.apiKeyOnly) {
    const hostCloud = resolveHostCloudCredential(provider);
    if (hostCloud) {
      return { apiKey: hostCloud.apiKey, source: hostCloud.source, mode: "api-key" }; // secret-scan-ok: marker
    }
    const syntheticLocalAuth = resolveSyntheticLocalProviderAuth({ cfg, provider });
    if (syntheticLocalAuth) {
      return syntheticLocalAuth;
    }
    if (authOverride === undefined && hasBedrockHostAuth(provider, cfg)) {
      return resolveAwsSdkAuthInfo();
    }
  }

  if (storeUnavailableFenced) {
    throw new FailoverError(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL, {
      reason: "auth",
      provider,
      ...(params.modelId ? { model: params.modelId } : {}),
    });
  }

  // Nothing resolved from the auth store or a keyless source. If the canonical
  // auth store is present-but-unreadable, THAT -- not a missing key -- is why.
  // Surface the real (file/permission or corruption) cause so the operator
  // fixes the file instead of chasing a phantom per-provider "no key".
  const authLoadError = getAuthStoreLoadError(params.agentDir);
  if (authLoadError) {
    throw new Error(
      [
        `Auth store unreadable at ${authLoadError.path} (${authLoadError.code}).`,
        `Provider "${provider}" has no connection to fall back on and the credential store could not be read,`,
        `so its API key cannot be loaded. This is a file/permission or corruption problem, not a missing key --`,
        `the file was left untouched. Fix it (e.g. restore ownership/permissions) and reload the gateway.`,
      ].join(" "),
    );
  }

  if (params.allowProviderPlugins !== false) {
    const providerConfig = resolveProviderConfig(cfg, provider);
    const hasInlineConfiguredModels = Array.isArray(providerConfig?.models) && providerConfig.models.length > 0;
    const missingAuthScope = !hasInlineConfiguredModels
      ? resolveMissingAuthMessagePluginScope({
          provider,
          config: cfg,
        })
      : undefined;
    if (missingAuthScope?.pluginIds.length) {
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
  throw new Error(
    [
      `No API key found for provider "${provider}".`,
      "Connect it on the Accounts page; a key in the environment or the config is not used.",
      `Auth store: ${authStorePath} (agentDir: ${resolvedAgentDir}).`,
      `Configure auth for this agent (${formatCliCommand("1p agents add <id>")}) or copy auth-profiles.json from the main agentDir.`,
    ].join(" "),
  );
}

export type ModelAuthMode = "api-key" | "oauth" | "token" | "mixed" | "aws-sdk" | "unknown";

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

  if (resolveHostCloudCredential(resolved)) {
    return "api-key";
  }

  if (authOverride === undefined && hasBedrockHostAuth(resolved, cfg)) {
    return "aws-sdk";
  }

  return "unknown";
}

/** Whether an account of the pool the call pays from (the turn's own; with no chat, Default Pool) gives a key now. */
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

  const poolId = poolIdOfCall();
  const order = resolveAuthProfileOrder({
    cfg,
    store,
    provider,
    preferredProfile,
    ...(poolId ? { poolId } : {}),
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
    if (resolveHostCloudCredential(provider)) {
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
  allowedProfiles?: readonly string[];
  allowedInOrder?: boolean;
  poolId?: string;
  store?: AuthProfileStore;
  agentDir?: string;
  allowProviderPlugins?: boolean;
  apiKeyOnly?: boolean;
  routableFor?: RoutableKind;
  use?: AccountUse;
  /** The turn the key is for: an account its switches keep from it is not used (`resolveApiKeyForProvider`). */
  turnContext?: TurnContextInput;
  /** Only `profileId`'s own sign-in may answer (`resolveApiKeyForProvider`). */
  exactProfile?: boolean;
  /** `AuthProfileOrderParams.keepSwitchedOffRouters`: for the inference endpoints, whose account walk refuses it. */
  keepSwitchedOffRouters?: boolean;
  /** An account the owner turned off gives no key (`resolveApiKeyForProvider`). */
  skipTurnedOff?: boolean;
}): Promise<ResolvedProviderAuth> {
  // The Player One AI row runs on its plan's account alone, even when a caller names another (a pin, a probe): it is
  // priced at $0, and an operator's own key of the provider bills per use. Without the plan's account, the row fails.
  if (params.profileId && !mayServePlanRow(params.model.provider, params.profileId)) {
    throw new Error(
      `Player One AI runs only on its Player One plan's account, not on "${params.profileId}". Use Check again on the Player One Provider card, or pick another model.`,
    );
  }
  let auth: ResolvedProviderAuth;
  try {
    auth = await resolveApiKeyForProvider({
      provider: params.model.provider,
      modelId: params.model.id,
      cfg: params.cfg,
      profileId: params.profileId,
      preferredProfile: params.preferredProfile,
      ...(params.allowedProfiles !== undefined ? { allowedProfiles: params.allowedProfiles } : {}),
      ...(params.allowedInOrder ? { allowedInOrder: true } : {}),
      ...(params.poolId ? { poolId: params.poolId } : {}),
      store: params.store,
      agentDir: params.agentDir,
      allowProviderPlugins: params.allowProviderPlugins,
      apiKeyOnly: params.apiKeyOnly,
      routableFor: params.routableFor,
      ...(params.use ? { use: params.use } : {}),
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
      ...(params.exactProfile ? { exactProfile: true } : {}),
      ...(params.keepSwitchedOffRouters ? { keepSwitchedOffRouters: true } : {}),
      ...(params.skipTurnedOff ? { skipTurnedOff: true } : {}),
      excludeManagedInfrastructure: true,
    });
  } catch (err) {
    // Never mask a sign-in destination security refusal (e.g. a rogue baseUrl or
    // wire API override on an OAuth/token profile) behind extension_not_installed.
    if (err instanceof FailoverError && err.code === "extension_not_installed") {
      const store = params.store ?? ensureAuthProfileStore(params.agentDir);
      const refusedProfileId = err.profileId ?? params.profileId ?? params.preferredProfile;
      const signInMode = signInModeOfCredential(refusedProfileId ? store.profiles?.[refusedProfileId] : undefined);
      if (signInMode) {
        assertSignInDestination(params.model, signInMode);
      }
    }
    throw err;
  }
  assertBedrockKeyDestination(params.model, auth);
  // A sign-in goes only to its provider's own service, over its own API; an API key follows a configured address.
  assertSignInDestination(params.model, auth.mode);
  return auth;
}

/**
 * An Amazon Bedrock key (a stored connection's) is handed out only for a model it can reach Bedrock on: the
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

/**
 * True when a chat's own picked model or account requires a stored sign-in/credential
 * (so it stops when the pool store cannot be read rather than falling back to a keyless
 * provider that needs no sign-in). Mirrors the keyless sources checked by
 * `resolveApiKeyForProvider`.
 */
export function pinnedChoiceNeedsSignIn(params: {
  provider?: string;
  profileId?: string;
  store?: AuthProfileStore | null;
  cfg?: PlayerOneConfig;
}): boolean {
  const profileId = params.profileId?.trim();
  if (profileId) {
    if (params.store && isKeylessStoredProfile(params.store, profileId)) {
      return false;
    }
    return true;
  }
  const provider = params.provider?.trim();
  if (!provider) {
    return false;
  }
  const normalized = normalizeProviderIdForAuth(provider);
  if (params.store?.profiles) {
    const providerProfiles = Object.entries(params.store.profiles).filter(
      ([, cred]) => normalizeProviderIdForAuth(cred.provider) === normalized,
    );
    if (providerProfiles.length > 0) {
      return !providerProfiles.every(([id]) => isKeylessStoredProfile(params.store!, id));
    }
  }
  if (
    fixtureProviderPassesPoolFence(provider, params.cfg) ||
    resolveHostCloudCredential(provider) ||
    resolveSyntheticLocalProviderAuth({ cfg: params.cfg, provider }) ||
    hasBedrockHostAuth(provider, params.cfg)
  ) {
    return false;
  }
  return true;
}

/**
 * What a call may use while its chat's account pools can't be read and Default Pool only stands in for them: nothing
 * that needs a sign-in. An account of another provider, such as the one a chat was on before its model changed, says
 * nothing of this one. Where the provider also holds accounts that need a sign-in, the call is held to the named one,
 * so moving on from it never reaches them.
 */
export function accountsWithoutSignIn(params: {
  provider: string;
  profileId?: string;
  allowedProfileIds?: readonly string[];
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
}): { usable: false } | { usable: true; allowedProfileIds?: readonly string[] } {
  const { provider, store, cfg, allowedProfileIds } = params;
  const id = params.profileId?.trim();
  const holder = id ? store.profiles?.[id]?.provider : undefined;
  const named = holder && normalizeProviderIdForAuth(holder) !== normalizeProviderIdForAuth(provider) ? undefined : id;
  if (pinnedChoiceNeedsSignIn({ provider, ...(named ? { profileId: named } : {}), store, cfg })) {
    return { usable: false };
  }
  const reach = allowedProfileIds ?? listProfilesForProvider(store, provider);
  if (reach.every((profileId) => isKeylessStoredProfile(store, profileId))) {
    return { usable: true, ...(allowedProfileIds ? { allowedProfileIds } : {}) };
  }
  return named && reach.includes(named) ? { usable: true, allowedProfileIds: [named] } : { usable: false };
}
