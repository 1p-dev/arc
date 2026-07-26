import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { loadConfig, type OpenClawConfig } from "../../config/config.js";
import { coerceSecretRef } from "../../config/types.secrets.js";
import {
  formatProviderAuthProfileApiKeyWithPlugin,
  refreshProviderOAuthCredentialWithPlugin,
} from "../../plugins/provider-runtime.runtime.js";
import { resolveSecretRefString, type SecretRefResolveCache } from "../../secrets/resolve.js";
import {
  isVaultBackedOAuthCredential,
  resolveOAuthCredential,
  rotateOAuthCredential,
} from "../../vault/oauth-credentials.js";
import { createVaultSecretRefResolver } from "../../vault/runtime.js";
import { refreshChutesTokens } from "../chutes-oauth.js";
import { log } from "./constants.js";
import { resolveTokenExpiryState } from "./credential-state.js";
import { formatAuthDoctorHint } from "./doctor.js";
import { oauthDebugLog } from "./oauth-debug-log.js";
import { suggestOAuthProfileIdForLegacyDefault } from "./repair.js";
import { publishAuthProfileCredentialUpdate } from "./runtime-credential-updates.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  resolveAuthProfileStoreIdentity,
  saveAuthProfileStore,
  withAuthProfileStoreLock,
} from "./store.js";
import type { AuthProfileStore, OAuthCredential, ResolvedOAuthCredential } from "./types.js";

// pi 0.8x: OAuth capability lives on the provider definitions (ProviderAuth),
// not a dedicated getOAuthProviders export. Fail-open like the old shape check.
function listOAuthProviderIds(): string[] {
  try {
    return builtinProviders()
      .filter((provider) => provider.auth?.oauth)
      .map((provider) => provider.id);
  } catch {
    return [];
  }
}

const OAUTH_PROVIDER_IDS = new Set<string>(listOAuthProviderIds());

const isOAuthProvider = (provider: string): boolean => OAUTH_PROVIDER_IDS.has(provider);

const resolveOAuthProvider = (provider: string): string | null =>
  isOAuthProvider(provider) ? provider : null;

/**
 * Refresh an OAuth credential through the provider's pi OAuthAuth flow and
 * derive the request api key from it. Replaces pi 0.61.1's getOAuthApiKey,
 * keeping its result shape. Returns null when the provider has no flow.
 */
async function refreshOAuthCredentialViaPiFlow(
  provider: string,
  credentials: OAuthCredentials, // secret-scan-ok: type annotation only
): Promise<{ apiKey: string; newCredentials: OAuthCredentials } | null> { // secret-scan-ok: type only
  let flow;
  try {
    flow = builtinProviders().find((candidate) => candidate.id === provider)?.auth?.oauth;
  } catch {
    return null;
  }
  if (!flow) {
    return null;
  }
  const refreshed = await flow.refresh({ ...credentials, type: "oauth" });
  const auth = await flow.toAuth(refreshed);
  const { type: _type, ...newCredentials } = refreshed;
  return { apiKey: auth.apiKey ?? refreshed.access, newCredentials }; // secret-scan-ok: runtime refresh result
}

/** Bearer-token auth modes that are interchangeable (oauth tokens and raw tokens). */
const BEARER_AUTH_MODES = new Set(["oauth", "token"]);

const isCompatibleModeType = (mode: string | undefined, type: string | undefined): boolean => {
  if (!mode || !type) {
    return false;
  }
  if (mode === type) {
    return true;
  }
  // Both token and oauth represent bearer-token auth paths — allow bidirectional compat.
  return BEARER_AUTH_MODES.has(mode) && BEARER_AUTH_MODES.has(type);
};

function isProfileConfigCompatible(params: {
  cfg?: OpenClawConfig;
  profileId: string;
  provider: string;
  mode: "api_key" | "token" | "oauth";
  allowOAuthTokenCompatibility?: boolean;
}): boolean {
  const profileConfig = params.cfg?.auth?.profiles?.[params.profileId];
  if (profileConfig && profileConfig.provider !== params.provider) {
    return false;
  }
  if (profileConfig && !isCompatibleModeType(profileConfig.mode, params.mode)) {
    return false;
  }
  return true;
}

async function buildOAuthApiKey(
  provider: string,
  credentials: ResolvedOAuthCredential, // secret-scan-ok
): Promise<string> {
  const formatted = await formatProviderAuthProfileApiKeyWithPlugin({
    provider,
    context: credentials,
  });
  return typeof formatted === "string" && formatted.length > 0 ? formatted : credentials.access;
}

function buildApiKeyProfileResult(params: { apiKey: string; provider: string; email?: string }) {
  return {
    apiKey: params.apiKey,
    provider: params.provider,
    email: params.email,
  };
}

async function buildOAuthProfileResult(params: {
  provider: string;
  credentials: ResolvedOAuthCredential; // secret-scan-ok
  email?: string;
}) {
  return buildApiKeyProfileResult({
    apiKey: await buildOAuthApiKey(params.provider, params.credentials),
    provider: params.provider,
    email: params.email,
  });
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ResolveApiKeyForProfileParams = {
  cfg?: OpenClawConfig;
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
};

type SecretDefaults = NonNullable<OpenClawConfig["secrets"]>["defaults"];

function adoptNewerMainOAuthCredential(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  cred: OAuthCredential;
}): OAuthCredential | null {
  if (!params.agentDir) {
    return null;
  }
  try {
    const mainStore = ensureAuthProfileStore(undefined);
    const mainCred = mainStore.profiles[params.profileId];
    if (
      mainCred?.type === "oauth" &&
      mainCred.provider === params.cred.provider &&
      Number.isFinite(mainCred.expires) &&
      (!Number.isFinite(params.cred.expires) || mainCred.expires > params.cred.expires)
    ) {
      params.store.profiles[params.profileId] = { ...mainCred };
      saveAuthProfileStore(params.store, params.agentDir);
      log.info("adopted newer OAuth credentials from main agent", {
        profileId: params.profileId,
        agentDir: params.agentDir,
        expires: new Date(mainCred.expires).toISOString(),
      });
      oauthDebugLog("adopt_from_main", {
        profileId: params.profileId,
        agentDir: params.agentDir,
        newExpires: new Date(mainCred.expires).toISOString(),
      });
      return mainCred;
    }
  } catch (err) {
    // Best-effort: don't crash if main agent store is missing or unreadable.
    log.debug("adoptNewerMainOAuthCredential failed", {
      profileId: params.profileId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

async function refreshOAuthTokenWithLock(params: {
  profileId: string;
  agentDir?: string;
}): Promise<{ apiKey: string; newCredentials: OAuthCredentials } | null> {
  // Lock the store being refreshed. The central mutation queue resolves symlink
  // aliases to one real-path key, so agents sharing the canonical file still
  // serialise while legacy independent stores do not block one another.
  return await withAuthProfileStoreLock({
    agentDir: params.agentDir,
    task: async () => {
      const store = ensureAuthProfileStore(params.agentDir);
      const storedCred = store.profiles[params.profileId];
      if (!storedCred || storedCred.type !== "oauth") {
        return null;
      }
      const cred = await resolveOAuthCredential({
        profileId: params.profileId,
        credential: storedCred,
      });

      if (Date.now() < cred.expires) {
        return {
          apiKey: await buildOAuthApiKey(cred.provider, cred),
          newCredentials: cred,
        };
      }

      const pluginRefreshed = await refreshProviderOAuthCredentialWithPlugin({
        provider: cred.provider,
        context: cred,
      });
      const refreshTail = cred.refresh.slice(-8);
      oauthDebugLog("refresh_attempt", {
        provider: cred.provider,
        profileId: params.profileId,
        expires: new Date(cred.expires).toISOString(),
        refreshTail,
        agentDir: params.agentDir || "default",
      });

      let result: { apiKey: string; newCredentials: OAuthCredentials } | null; // secret-scan-ok: type only
      try {
        result = pluginRefreshed
          ? {
              apiKey: await buildOAuthApiKey(cred.provider, {
                ...cred,
                ...pluginRefreshed,
              }),
              newCredentials: pluginRefreshed, // secret-scan-ok: provider runtime result
            }
          : String(cred.provider) === "chutes"
            ? await (async () => {
                const newCredentials = await refreshChutesTokens({
                  credential: cred,
                });
                return { apiKey: newCredentials.access, newCredentials }; // secret-scan-ok: runtime refresh result
              })()
            : await (async () => {
                const oauthProvider = resolveOAuthProvider(cred.provider);
                if (!oauthProvider) {
                  return null;
                }
                return await refreshOAuthCredentialViaPiFlow(oauthProvider, cred);
              })();
      } catch (err) {
        oauthDebugLog("refresh_FAILED", {
          provider: cred.provider,
          profileId: params.profileId,
          refreshTail,
          error: err instanceof Error ? err.message : String(err),
        });
        // Clear the in-memory cache on failure so the next attempt reads fresh
        // credentials from disk. Without this, a stale cached token causes
        // every subsequent refresh to fail with revoked refresh tokens, even
        // after re-authentication writes a valid token to disk.
        clearRuntimeAuthProfileStoreSnapshots();
        oauthDebugLog("cache_cleared", { profileId: params.profileId, reason: "refresh_failed" });
        throw err;
      }

      if (!result) {
        return null;
      }

      oauthDebugLog("refresh_success", {
        provider: cred.provider,
        profileId: params.profileId,
        newExpires: result.newCredentials.expires
          ? new Date(result.newCredentials.expires).toISOString()
          : "N/A",
        newRefreshTail: result.newCredentials.refresh
          ? result.newCredentials.refresh.slice(-8)
          : "NONE",
      });

      const refreshedCredential/* secret-scan-ok */ : ResolvedOAuthCredential = {
        ...cred,
        ...result.newCredentials,
        type: "oauth",
        provider: cred.provider,
      };
      store.profiles[params.profileId] = isVaultBackedOAuthCredential(storedCred)
        ? await rotateOAuthCredential({
            profileId: params.profileId,
            stored: storedCred,
            credential: refreshedCredential, // secret-scan-ok
          })
        : refreshedCredential;
      saveAuthProfileStore(store, params.agentDir);
      // Close the post-save/pre-notification window for runs that start after
      // persistence and therefore have no listener yet.
      clearRuntimeAuthProfileStoreSnapshots();
      publishAuthProfileCredentialUpdate({
        storeIdentity: resolveAuthProfileStoreIdentity(params.agentDir),
        profileId: params.profileId,
        credential: refreshedCredential, // secret-scan-ok: in-process runtime event
        storedCredential: store.profiles[params.profileId], // secret-scan-ok: post-persist value
      });
      oauthDebugLog("cache_cleared", { profileId: params.profileId });

      return result;
    },
  });
}

async function tryResolveOAuthProfile(
  params: ResolveApiKeyForProfileParams,
): Promise<{ apiKey: string; provider: string; email?: string } | null> {
  const { cfg, store, profileId } = params;
  const storedCred = store.profiles[profileId];
  if (!storedCred || storedCred.type !== "oauth") {
    return null;
  }
  if (
    !isProfileConfigCompatible({
      cfg,
      profileId,
      provider: storedCred.provider,
      mode: storedCred.type,
    })
  ) {
    return null;
  }
  const cred = await resolveOAuthCredential({ profileId, credential: storedCred });

  if (Date.now() < cred.expires) {
    return await buildOAuthProfileResult({
      provider: cred.provider,
      credentials: cred,
      email: cred.email,
    });
  }

  const refreshed = await refreshOAuthTokenWithLock({
    profileId,
    agentDir: params.agentDir,
  });
  if (!refreshed) {
    return null;
  }
  return buildApiKeyProfileResult({
    apiKey: refreshed.apiKey,
    provider: cred.provider,
    email: cred.email,
  });
}

async function resolveProfileSecretString(params: {
  profileId: string;
  provider: string;
  value: string | undefined;
  valueRef: unknown;
  refDefaults: SecretDefaults | undefined;
  configForRefResolution: OpenClawConfig;
  cache: SecretRefResolveCache;
  inlineFailureMessage: string;
  refFailureMessage: string;
}): Promise<string | undefined> {
  const integrationId = `provider:${params.provider.trim().toLowerCase()}`;
  const vaultResolver = createVaultSecretRefResolver({
    principalType: "integration",
    principalId: integrationId,
    consumer: integrationId,
    purpose: "provider authentication",
  });
  let resolvedValue = params.value?.trim();
  if (resolvedValue) {
    const inlineRef = coerceSecretRef(resolvedValue, params.refDefaults);
    if (inlineRef) {
      try {
        resolvedValue = await resolveSecretRefString(inlineRef, {
          config: params.configForRefResolution,
          env: process.env,
          cache: params.cache,
          vaultResolver,
        });
      } catch (err) {
        log.debug(params.inlineFailureMessage, {
          profileId: params.profileId,
          provider: params.provider,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const explicitRef = coerceSecretRef(params.valueRef, params.refDefaults);
  if (!resolvedValue && explicitRef) {
    try {
      resolvedValue = await resolveSecretRefString(explicitRef, {
        config: params.configForRefResolution,
        env: process.env,
        cache: params.cache,
        vaultResolver,
      });
    } catch (err) {
      log.debug(params.refFailureMessage, {
        profileId: params.profileId,
        provider: params.provider,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return resolvedValue;
}

export async function resolveApiKeyForProfile(
  params: ResolveApiKeyForProfileParams,
): Promise<{ apiKey: string; provider: string; email?: string } | null> {
  const { cfg, store, profileId } = params;
  const cred = store.profiles[profileId];
  if (!cred) {
    return null;
  }
  if (
    !isProfileConfigCompatible({
      cfg,
      profileId,
      provider: cred.provider,
      mode: cred.type,
      // Compatibility: treat "oauth" config as compatible with stored token profiles.
      allowOAuthTokenCompatibility: true,
    })
  ) {
    return null;
  }

  const refResolveCache: SecretRefResolveCache = {};
  const configForRefResolution = cfg ?? loadConfig();
  const refDefaults = configForRefResolution.secrets?.defaults;

  if (cred.type === "api_key") {
    const key = await resolveProfileSecretString({
      profileId,
      provider: cred.provider,
      value: cred.key,
      valueRef: cred.keyRef,
      refDefaults,
      configForRefResolution,
      cache: refResolveCache,
      inlineFailureMessage: "failed to resolve inline auth profile api_key ref",
      refFailureMessage: "failed to resolve auth profile api_key ref",
    });
    if (!key) {
      return null;
    }
    return buildApiKeyProfileResult({ apiKey: key, provider: cred.provider, email: cred.email });
  }
  if (cred.type === "token") {
    const expiryState = resolveTokenExpiryState(cred.expires);
    if (expiryState === "expired" || expiryState === "invalid_expires") {
      return null;
    }
    const token = await resolveProfileSecretString({
      profileId,
      provider: cred.provider,
      value: cred.token,
      valueRef: cred.tokenRef,
      refDefaults,
      configForRefResolution,
      cache: refResolveCache,
      inlineFailureMessage: "failed to resolve inline auth profile token ref",
      refFailureMessage: "failed to resolve auth profile token ref",
    });
    if (!token) {
      return null;
    }
    return buildApiKeyProfileResult({ apiKey: token, provider: cred.provider, email: cred.email });
  }

  const storedOAuthCred =
    adoptNewerMainOAuthCredential({
      store,
      profileId,
      agentDir: params.agentDir,
      cred,
    }) ?? cred;
  const oauthCred = await resolveOAuthCredential({
    profileId,
    credential: storedOAuthCred, // secret-scan-ok
  });

  if (Date.now() < oauthCred.expires) {
    return await buildOAuthProfileResult({
      provider: oauthCred.provider,
      credentials: oauthCred,
      email: oauthCred.email,
    });
  }

  try {
    const result = await refreshOAuthTokenWithLock({
      profileId,
      agentDir: params.agentDir,
    });
    if (!result) {
      return null;
    }
    return buildApiKeyProfileResult({
      apiKey: result.apiKey,
      provider: cred.provider,
      email: cred.email,
    });
  } catch (error) {
    const refreshedStore = ensureAuthProfileStore(params.agentDir);
    const refreshed = refreshedStore.profiles[profileId];
    if (refreshed?.type === "oauth" && Date.now() < refreshed.expires) {
      const resolvedRefreshed = await resolveOAuthCredential({
        profileId,
        credential: refreshed,
      });
      return await buildOAuthProfileResult({
        provider: refreshed.provider,
        credentials: resolvedRefreshed, // secret-scan-ok
        email: refreshed.email ?? cred.email,
      });
    }
    const fallbackProfileId = suggestOAuthProfileIdForLegacyDefault({
      cfg,
      store: refreshedStore,
      provider: cred.provider,
      legacyProfileId: profileId,
    });
    if (fallbackProfileId && fallbackProfileId !== profileId) {
      try {
        const fallbackResolved = await tryResolveOAuthProfile({
          cfg,
          store: refreshedStore,
          profileId: fallbackProfileId,
          agentDir: params.agentDir,
        });
        if (fallbackResolved) {
          return fallbackResolved;
        }
      } catch {
        // keep original error
      }
    }

    // Fallback: if this is a secondary agent, try using the main agent's credentials
    if (params.agentDir) {
      try {
        const mainStore = ensureAuthProfileStore(undefined); // main agent (no agentDir)
        const mainCred = mainStore.profiles[profileId];
        if (mainCred?.type === "oauth" && Date.now() < mainCred.expires) {
          // Main agent has fresh credentials - copy them to this agent and use them
          refreshedStore.profiles[profileId] = { ...mainCred };
          saveAuthProfileStore(refreshedStore, params.agentDir);
          log.info("inherited fresh OAuth credentials from main agent", {
            profileId,
            agentDir: params.agentDir,
            expires: new Date(mainCred.expires).toISOString(),
          });
          const resolvedMainCred = await resolveOAuthCredential({
            profileId,
            credential: mainCred,
          });
          return await buildOAuthProfileResult({
            provider: mainCred.provider,
            credentials: resolvedMainCred, // secret-scan-ok
            email: mainCred.email,
          });
        }
      } catch {
        // keep original error if main agent fallback also fails
      }
    }

    const message = extractErrorMessage(error);
    const hint = await formatAuthDoctorHint({
      cfg,
      store: refreshedStore,
      provider: cred.provider,
      profileId,
    });
    throw new Error(
      `OAuth token refresh failed for ${cred.provider}: ${message}. ` +
        "Please try again or re-authenticate." +
        (hint ? `\n\n${hint}` : ""),
      { cause: error },
    );
  }
}
