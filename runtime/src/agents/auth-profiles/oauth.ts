import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { coerceSecretRef, type SecretRef } from "../../config/types.secrets.js";
import { type Deadline, deadlineSignal } from "../../infra/timeout.js";
import { formatProviderAuthProfileApiKeyWithPlugin } from "../../plugins/provider-runtime.runtime.js";
import {
  resolveSecretRefString,
  type SecretRefResolveCache,
  type VaultSecretRefResolver,
} from "../../secrets/resolve.js";
import {
  isVaultBackedOAuthCredential,
  resolveOAuthCredential,
  rotateOAuthCredential,
} from "../../vault/oauth-credentials.js";
import { createVaultSecretRefResolver } from "../../vault/runtime.js";
import { FailoverError, resolveFailoverReasonFromError } from "../failover-error.js";
import { exchangeProviderOAuthCredential, ProviderOAuthRefreshNotSupportedError } from "../provider-oauth-refresh.js";
import { bindRouterCredentialOfProfile } from "../providers/router-credential-binding.js";
import { getProvider } from "../providers/store.js";
import { getVirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import { log } from "./constants.js";
import { resolveTokenExpiryState } from "./credential-state.js";
import { formatAuthDoctorHint } from "./doctor.js";
import {
  isCredentialExtensionInstalled,
  isOAuthExtensionInstalled,
  mayCredentialExtensionServe,
} from "./extension-ready.js";
import { writeOAuthDiagnosticEvent } from "./oauth-debug-log.js";
import {
  beginOAuthRefreshAttempt,
  resolveOAuthRefreshAttemptAuthority,
  type OAuthRefreshAttempt,
} from "./oauth-refresh-attempt.js";
import {
  clearOAuthRefreshCredentialTerminal,
  computeOAuthRefreshFailureState,
  describeOAuthRefreshExchangeError,
  hashOAuthRefreshCredential,
  markOAuthRefreshCredentialTerminal,
  resolveOAuthRefreshFailureGate,
  startOAuthRefreshOwner,
} from "./oauth-refresh-failure.js";
import { applyOAuthRefreshPostPersistSideEffects } from "./oauth-refresh-post-persist.js";
import { announceOAuthTerminalTransition } from "./oauth-terminal-events.js";
import { announceOAuthTransientStreak } from "./oauth-transient-streak.js";
import { suggestOAuthProfileIdForLegacyDefault } from "./repair.js";
import { publishAuthProfileCredentialUpdate } from "./runtime-credential-updates.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  resolveAuthProfileStoreIdentity,
  updateAuthProfileStoreWithLock,
} from "./store.js";
import type { AuthProfileCredential, AuthProfileStore, OAuthCredential, ResolvedOAuthCredential } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

export const REACTIVE_OAUTH_REFRESH_DEADLINE_MS = 180_000;

class AmbiguousReactiveOAuthRefreshTimeoutError extends Error {
  readonly oauthRefreshCredentialConsumed = true;

  constructor(timeoutMs: number) {
    super(`OAuth token refresh did not settle after ${timeoutMs}ms`);
    this.name = "AmbiguousReactiveOAuthRefreshTimeoutError";
  }
}

type ReactiveOAuthRefreshDeadline = {
  callerDeadline: Promise<AmbiguousReactiveOAuthRefreshTimeoutError>;
  timeoutError: AmbiguousReactiveOAuthRefreshTimeoutError;
  start: () => void;
  expired: () => boolean;
  settle: () => void;
};

/**
 * The caller's deadline for a reactive refresh, armed when the exchange starts
 * and shared with every caller that joins it. It only stops the waiting: the
 * exchange keeps running and its result is still persisted.
 */
function createReactiveOAuthRefreshDeadline(): ReactiveOAuthRefreshDeadline {
  const timeoutError = new AmbiguousReactiveOAuthRefreshTimeoutError(REACTIVE_OAUTH_REFRESH_DEADLINE_MS);
  let deadline: Deadline | undefined;
  let resolveCallerDeadline!: (error: AmbiguousReactiveOAuthRefreshTimeoutError) => void;
  const callerDeadline = new Promise<AmbiguousReactiveOAuthRefreshTimeoutError>((resolve) => {
    resolveCallerDeadline = resolve;
  });
  return {
    callerDeadline,
    timeoutError,
    start: () => {
      if (deadline) {
        throw new Error("Reactive OAuth refresh deadline started more than once");
      }
      deadline = deadlineSignal({ timeoutMs: REACTIVE_OAUTH_REFRESH_DEADLINE_MS, label: "OAuth token refresh" });
      deadline.signal.addEventListener("abort", () => resolveCallerDeadline(timeoutError), { once: true });
    },
    expired: () => deadline?.signal.aborted === true,
    settle: () => deadline?.clear(),
  };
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
  cfg?: PlayerOneConfig;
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

function hasUsableOAuthRefreshResult(provider: string, credential: unknown): credential is OAuthCredentials {
  if (credential === null || typeof credential !== "object") {
    return false;
  }
  const value = credential as Record<string, unknown>;
  if (
    typeof value.access !== "string" ||
    !value.access.trim() ||
    typeof value.expires !== "number" ||
    !Number.isFinite(value.expires) ||
    value.expires <= Date.now()
  ) {
    return false;
  }
  // OpenRouter's OAuth exchange yields a permanent API key, not a rotating
  // refresh token. Every other registered refresh path must return a usable
  // refresh credential so a malformed/consumed success is never persisted.
  return provider === "openrouter" || (typeof value.refresh === "string" && value.refresh.trim().length > 0);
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

export function terminalOAuthRefreshError(params: {
  provider: string;
  profileId: string;
  cause?: unknown;
}): FailoverError {
  return new FailoverError(
    `OAuth session for ${params.provider} can no longer be refreshed. Reconnect this provider account.`,
    {
      reason: "auth_permanent",
      provider: params.provider,
      profileId: params.profileId,
      code: "oauth_refresh_reconnect_required",
      cause: params.cause,
    },
  );
}

function deferredOAuthRefreshError(params: {
  provider: string;
  profileId: string;
  retryAfterMs: number;
}): FailoverError {
  return new FailoverError(
    `OAuth token refresh for ${params.provider} is temporarily delayed. Retry after ${Math.max(
      1,
      Math.ceil(params.retryAfterMs / 1_000),
    )} seconds.`,
    {
      reason: "overloaded",
      provider: params.provider,
      profileId: params.profileId,
      code: "oauth_refresh_retry_deferred",
      retryAfterMs: params.retryAfterMs,
    },
  );
}

function inFlightOAuthRefreshError(params: { provider: string; profileId: string; cause?: unknown }): FailoverError {
  return new FailoverError(`OAuth token refresh for ${params.provider} is still in progress.`, {
    reason: "timeout",
    provider: params.provider,
    profileId: params.profileId,
    code: "oauth_refresh_in_flight",
    retryAfterMs: 5_000,
    cause: params.cause,
  });
}

function transientOAuthRefreshError(params: {
  provider: string;
  profileId: string;
  retryAfterMs: number;
  cause: unknown;
}): FailoverError {
  const classified = resolveFailoverReasonFromError(params.cause);
  // A token-endpoint 429 is provider-auth infrastructure throttling, not the
  // account's model-usage ceiling. Generic auth/format failures are likewise
  // not proof that the refresh credential is dead; only the refresh-specific
  // terminal classifier may make that decision.
  const reason = classified === "timeout" ? "timeout" : "overloaded";
  return new FailoverError(
    `OAuth token refresh for ${params.provider} failed temporarily. Retry after ${Math.max(
      1,
      Math.ceil(params.retryAfterMs / 1_000),
    )} seconds.`,
    {
      reason,
      provider: params.provider,
      profileId: params.profileId,
      code: "oauth_refresh_retry_scheduled",
      retryAfterMs: params.retryAfterMs,
      cause: params.cause,
    },
  );
}

type ResolveApiKeyForProfileParams = {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  /** Operator-interactive resolution (a Test button, a doctor command): force
   * one real exchange through any active backoff instead of deferring. */
  force?: boolean;
  /** Only this account may answer: a sign-in that can't be refreshed fails, and no other sign-in stands in for it. */
  exactProfile?: boolean;
  /**
   * Passive display-only resolution (e.g. secondary agent stores during usage
   * enumeration): never adopt credentials from the main agent's store and never
   * refresh or rotate an expired OAuth chain. Returns `null` when an OAuth
   * token is expired rather than mutating disk.
   */
  readOnly?: boolean;
};

type SecretDefaults = NonNullable<PlayerOneConfig["secrets"]>["defaults"];

async function adoptNewerMainOAuthCredential(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  cred: OAuthCredential;
}): Promise<OAuthCredential | null> {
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
      let adopted = false;
      const updated = await updateAuthProfileStoreWithLock({
        agentDir: params.agentDir,
        updater: (freshStore) => {
          const current = freshStore.profiles[params.profileId];
          if (
            current?.type !== "oauth" ||
            current.provider !== mainCred.provider ||
            (Number.isFinite(current.expires) && current.expires >= mainCred.expires)
          ) {
            return false;
          }
          freshStore.profiles[params.profileId] = { ...mainCred };
          adopted = true;
          return true;
        },
      });
      if (updated && adopted) {
        params.store.profiles[params.profileId] = { ...mainCred };
        log.info("adopted newer OAuth credentials from main agent", {
          profileId: params.profileId,
          agentDir: params.agentDir,
          expires: new Date(mainCred.expires).toISOString(),
        });
        writeOAuthDiagnosticEvent("adopt_from_main", {
          source: "main_agent",
          profileId: params.profileId,
          provider: mainCred.provider,
          expiresAt: new Date(mainCred.expires).toISOString(),
        });
        return mainCred;
      }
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

type RefreshOAuthTokenParams = {
  profileId: string;
  provider: string;
  agentDir?: string;
  /** Operator-interactive trigger: bypass the failure gate and reset transient
   * backoff history, per the #480 ruling that a manual action overrides
   * cooldown timers. Terminal decisions are still never downgraded. */
  force?: boolean;
};

async function refreshOAuthTokenOwned(
  params: RefreshOAuthTokenParams,
  failureScope: { storeIdentity: string; profileId: string },
  deadline: ReactiveOAuthRefreshDeadline,
): Promise<{
  apiKey: string;
  newCredentials: OAuthCredentials; // secret-scan-ok: type-only credential shape
} | null> {
  if (!isOAuthExtensionInstalled(params.provider)) {
    return null;
  }
  const prepared: {
    status:
      | "pending"
      | "profile_not_found"
      | "extension_not_installed"
      | "credential_unavailable"
      | "valid"
      | "terminal_suppressed"
      | "retry_deferred"
      | "prepared";
    credential?: ResolvedOAuthCredential; // secret-scan-ok: runtime-only value
    attempt?: OAuthRefreshAttempt;
    error?: unknown;
    failedAt?: number;
    retryAt?: number;
  } = { status: "pending" };
  const preparedStore = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: async (store) => {
      const storedCred = store.profiles[params.profileId];
      if (!storedCred || storedCred.type !== "oauth") {
        prepared.status = "profile_not_found";
        return false;
      }
      if (!isCredentialExtensionInstalled(storedCred)) {
        prepared.status = "extension_not_installed";
        return false;
      }
      let cred: ResolvedOAuthCredential;
      try {
        cred = await resolveOAuthCredential({
          profileId: params.profileId,
          credential: storedCred,
        });
      } catch (error) {
        prepared.status = "credential_unavailable";
        prepared.error = error;
        return false;
      }

      if (Date.now() < cred.expires) {
        prepared.status = "valid";
        prepared.credential = cred;
        return false;
      }

      const credentialHash = hashOAuthRefreshCredential(cred); // secret-scan-ok: one-way hash
      const now = Date.now();
      const refreshGate = resolveOAuthRefreshFailureGate({
        state: store.usageStats?.[params.profileId]?.oauthRefreshFailure,
        credentialHash,
        now,
        ...(params.force ? { force: true } : {}),
        scope: failureScope,
      });
      if (refreshGate.status === "terminal_suppressed") {
        prepared.status = "terminal_suppressed";
        prepared.credential = cred;
        prepared.failedAt = refreshGate.failedAt;
        return false;
      }
      if (refreshGate.status === "retry_deferred") {
        prepared.status = "retry_deferred";
        prepared.credential = cred;
        prepared.retryAt = refreshGate.retryAt;
        return false;
      }

      // Forced attempt: clear transient history so escalation restarts from
      // this attempt's result (see RefreshOAuthTokenParams.force).
      if (params.force && store.usageStats?.[params.profileId]?.oauthRefreshFailure?.kind === "transient") {
        store.usageStats[params.profileId] = {
          ...store.usageStats[params.profileId],
          oauthRefreshFailure: undefined,
        };
      }
      prepared.attempt = beginOAuthRefreshAttempt({
        store,
        profileId: params.profileId,
        credential: cred, // secret-scan-ok: runtime provider input
        now,
      });
      prepared.status = "prepared";
      return true;
    },
  });

  if (!preparedStore) {
    throw transientOAuthRefreshError({
      provider: params.provider,
      profileId: params.profileId,
      retryAfterMs: 60_000,
      cause: new Error("OAuth refresh checkpoint could not be persisted"),
    });
  }
  if (prepared.status === "profile_not_found" || prepared.status === "extension_not_installed") {
    return null;
  }
  if (prepared.status === "credential_unavailable") {
    throw transientOAuthRefreshError({
      provider: params.provider,
      profileId: params.profileId,
      retryAfterMs: 60_000,
      cause: prepared.error,
    });
  }
  if (prepared.status === "valid" && prepared.credential) {
    return {
      apiKey: await buildOAuthApiKey(prepared.credential.provider, prepared.credential),
      newCredentials: prepared.credential, // secret-scan-ok: runtime credential object
    };
  }
  if (prepared.status === "terminal_suppressed" && prepared.credential) {
    throw terminalOAuthRefreshError({
      provider: prepared.credential.provider,
      profileId: params.profileId,
    });
  }
  if (prepared.status === "retry_deferred" && prepared.credential) {
    throw deferredOAuthRefreshError({
      provider: prepared.credential.provider,
      profileId: params.profileId,
      retryAfterMs: Math.max(1, prepared.retryAt! - Date.now()),
    });
  }
  if (prepared.status !== "prepared" || !prepared.attempt) {
    return null;
  }

  const attempt = prepared.attempt;
  const cred = attempt.credential; // secret-scan-ok: runtime provider input
  const refreshFingerprint = attempt.credentialHash.slice(0, 12);
  writeOAuthDiagnosticEvent("refresh_attempt", {
    source: "reactive_refresh",
    provider: cred.provider,
    profileId: params.profileId,
    expiresAt: cred.expires,
    refreshFingerprint,
  });

  const commitExchangeFailure = async (
    exchangeError: unknown,
    forceTerminal: boolean,
    refreshNotSupported = false,
  ): Promise<null> => {
    type CommitStatus = "pending" | "committed" | "superseded" | "credential_unavailable";
    let commitStatus: CommitStatus = "pending";
    const readCommitStatus = (): CommitStatus => commitStatus;
    let authorityError: unknown;
    let failureState: ReturnType<typeof computeOAuthRefreshFailureState> | undefined;
    const committedStore = await updateAuthProfileStoreWithLock({
      agentDir: params.agentDir,
      loadMode: "canonical-no-external-sync",
      updater: async (store) => {
        const authority = await resolveOAuthRefreshAttemptAuthority({
          store,
          profileId: params.profileId,
          provider: cred.provider,
          attempt,
        });
        if (authority.status === "superseded") {
          commitStatus = "superseded";
          return false;
        }
        if (authority.status === "credential_unavailable") {
          commitStatus = "credential_unavailable";
          authorityError = authority.error;
          return false;
        }
        const failedAt = Date.now();
        const existingStats = store.usageStats?.[params.profileId];
        failureState = computeOAuthRefreshFailureState({
          existing: existingStats?.oauthRefreshFailure,
          credentialHash: attempt.credentialHash,
          error: exchangeError,
          now: failedAt,
          forceTerminal,
          ...(refreshNotSupported ? { code: "refresh_not_supported" as const } : {}),
        });
        store.usageStats = store.usageStats ?? {};
        store.usageStats[params.profileId] = {
          ...existingStats,
          oauthRefreshFailure: failureState,
        };
        announceOAuthTerminalTransition({
          store,
          profileId: params.profileId,
          previous: existingStats?.oauthRefreshFailure,
          next: failureState,
        });
        announceOAuthTransientStreak({
          store,
          profileId: params.profileId,
          previous: existingStats?.oauthRefreshFailure,
          next: failureState,
        });
        commitStatus = "committed";
        return true;
      },
      onSavedSync: () => {
        if (failureState?.kind === "terminal") {
          markOAuthRefreshCredentialTerminal({
            scope: failureScope,
            credentialHash: attempt.credentialHash,
            failedAt: failureState.failedAt,
            attemptCount: failureState.attemptCount,
          });
        }
      },
    });
    const finalStatus = readCommitStatus();
    if (finalStatus === "superseded") {
      clearRuntimeAuthProfileStoreSnapshots();
      return null;
    }
    if (finalStatus === "credential_unavailable") {
      throw inFlightOAuthRefreshError({
        provider: cred.provider,
        profileId: params.profileId,
        cause: authorityError,
      });
    }
    if (!committedStore || finalStatus !== "committed" || !failureState) {
      throw inFlightOAuthRefreshError({
        provider: cred.provider,
        profileId: params.profileId,
        cause: exchangeError,
      });
    }
    const diagnostic = describeOAuthRefreshExchangeError(exchangeError);
    writeOAuthDiagnosticEvent("refresh_FAILED", {
      source: "reactive_refresh",
      provider: cred.provider,
      profileId: params.profileId,
      refreshFingerprint,
      kind: failureState.kind,
      attemptCount: failureState.attemptCount,
      retryAt: failureState.retryAt,
      code: refreshNotSupported ? "refresh_not_supported" : diagnostic.code,
      httpStatus: diagnostic.httpStatus,
      providerMessage: diagnostic.detail,
    });
    clearRuntimeAuthProfileStoreSnapshots();
    if (failureState.kind === "terminal") {
      throw terminalOAuthRefreshError({
        provider: cred.provider,
        profileId: params.profileId,
        cause: exchangeError,
      });
    }
    throw transientOAuthRefreshError({
      provider: cred.provider,
      profileId: params.profileId,
      retryAfterMs: Math.max(1, (failureState.retryAt ?? failureState.failedAt + 1) - failureState.failedAt),
      cause: exchangeError,
    });
  };

  let result: { newCredentials: OAuthCredentials }; // secret-scan-ok
  try {
    deadline.start();
    result = {
      newCredentials: await exchangeProviderOAuthCredential({ credential: cred }),
    };
  } catch (error) {
    const failure = deadline.expired() ? deadline.timeoutError : error;
    const refreshNotSupported = failure instanceof ProviderOAuthRefreshNotSupportedError;
    if (refreshNotSupported && !isOAuthExtensionInstalled(cred.provider)) {
      // Extension unmounted: never poison usageStats/terminalBlocks with forceTerminal.
      await updateAuthProfileStoreWithLock({
        agentDir: params.agentDir,
        loadMode: "canonical-no-external-sync",
        updater: (store) => {
          const existing = store.usageStats?.[params.profileId];
          if (existing?.oauthRefreshFailure?.attemptId !== attempt.attemptId) {
            return false;
          }
          store.usageStats![params.profileId] = {
            ...existing,
            oauthRefreshFailure: undefined,
          };
          return true;
        },
      }).catch(() => {});
      clearRuntimeAuthProfileStoreSnapshots();
      return null;
    }
    return await commitExchangeFailure(failure, refreshNotSupported, refreshNotSupported);
  }
  if (!hasUsableOAuthRefreshResult(cred.provider, result.newCredentials)) {
    return await commitExchangeFailure(
      new Error(`OAuth refresh returned invalid credentials for provider ${cred.provider}`),
      true,
    );
  }

  const committed: {
    status: "pending" | "updated" | "persist_failed" | "superseded" | "credential_unavailable";
    credential?: ResolvedOAuthCredential;
    storedCredential?: OAuthCredential;
    error?: unknown;
    failureState?: ReturnType<typeof computeOAuthRefreshFailureState>;
  } = { status: "pending" };
  const committedStore = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    loadMode: "canonical-no-external-sync",
    updater: async (store) => {
      const authority = await resolveOAuthRefreshAttemptAuthority({
        store,
        profileId: params.profileId,
        provider: cred.provider,
        attempt,
      });
      if (authority.status === "superseded") {
        committed.status = "superseded";
        return false;
      }
      if (authority.status === "credential_unavailable") {
        committed.status = "credential_unavailable";
        committed.error = authority.error;
        return false;
      }
      const refreshedCredential/* secret-scan-ok */ : ResolvedOAuthCredential = {
        ...authority.credential,
        ...result.newCredentials,
        type: "oauth",
        provider: authority.storedCredential.provider,
      };
      try {
        store.profiles[params.profileId] = isVaultBackedOAuthCredential(authority.storedCredential)
          ? await rotateOAuthCredential({
              profileId: params.profileId,
              stored: authority.storedCredential,
              credential: refreshedCredential, // secret-scan-ok
            })
          : refreshedCredential;
      } catch (error) {
        const existingStats = store.usageStats?.[params.profileId];
        const failureState = computeOAuthRefreshFailureState({
          existing: existingStats?.oauthRefreshFailure,
          credentialHash: attempt.credentialHash,
          error,
          now: Date.now(),
          forceTerminal: true,
        });
        store.usageStats = store.usageStats ?? {};
        store.usageStats[params.profileId] = {
          ...existingStats,
          oauthRefreshFailure: failureState,
        };
        announceOAuthTerminalTransition({
          store,
          profileId: params.profileId,
          previous: existingStats?.oauthRefreshFailure,
          next: failureState,
        });
        committed.status = "persist_failed";
        committed.error = error;
        committed.failureState = failureState;
        return true;
      }
      const usageStats = store.usageStats?.[params.profileId];
      if (usageStats?.oauthRefreshFailure) {
        store.usageStats![params.profileId] = {
          ...usageStats,
          oauthRefreshFailure: undefined,
        };
      }
      committed.status = "updated";
      committed.credential = refreshedCredential; // secret-scan-ok: runtime credential object
      committed.storedCredential = store.profiles[params.profileId] as OAuthCredential; // secret-scan-ok: runtime credential object
      return true;
    },
    onSavedSync: () => {
      if (committed.status === "persist_failed" && committed.failureState?.kind === "terminal") {
        markOAuthRefreshCredentialTerminal({
          scope: failureScope,
          credentialHash: attempt.credentialHash,
          failedAt: committed.failureState.failedAt,
          attemptCount: committed.failureState.attemptCount,
        });
        return;
      }
      if (committed.status !== "updated" || !committed.credential || !committed.storedCredential) {
        return;
      }
      clearOAuthRefreshCredentialTerminal({
        scope: failureScope,
        credentialHash: attempt.credentialHash,
      });
      clearRuntimeAuthProfileStoreSnapshots();
      publishAuthProfileCredentialUpdate({
        storeIdentity: resolveAuthProfileStoreIdentity(params.agentDir),
        profileId: params.profileId,
        credential: committed.credential, // secret-scan-ok: in-process runtime event
        storedCredential: committed.storedCredential, // secret-scan-ok: post-persist value
      });
    },
  });

  if (committed.status === "superseded") {
    clearRuntimeAuthProfileStoreSnapshots();
    return null;
  }
  if (committed.status === "credential_unavailable") {
    throw inFlightOAuthRefreshError({
      provider: cred.provider,
      profileId: params.profileId,
      cause: committed.error,
    });
  }
  if (committed.status === "persist_failed") {
    clearRuntimeAuthProfileStoreSnapshots();
    writeOAuthDiagnosticEvent("refresh_persist_FAILED", {
      source: "reactive_refresh",
      provider: cred.provider,
      profileId: params.profileId,
      refreshFingerprint,
      code: "credential_persist_failed",
    });
    throw terminalOAuthRefreshError({
      provider: cred.provider,
      profileId: params.profileId,
      cause: committed.error,
    });
  }
  if (!committedStore || committed.status !== "updated" || !committed.credential) {
    const nextHash = hashOAuthRefreshCredential({
      provider: cred.provider,
      refresh: result.newCredentials.refresh ?? cred.refresh,
    });
    markOAuthRefreshCredentialTerminal({
      scope: failureScope,
      credentialHash: nextHash,
      failedAt: Date.now(),
    });
    throw terminalOAuthRefreshError({
      provider: cred.provider,
      profileId: params.profileId,
      cause: new Error("Refreshed OAuth credential could not be persisted"),
    });
  }
  await applyOAuthRefreshPostPersistSideEffects({
    provider: committed.credential.provider,
    profileId: params.profileId,
    store: committedStore,
  });
  writeOAuthDiagnosticEvent("refresh_success", {
    source: "reactive_refresh",
    provider: cred.provider,
    profileId: params.profileId,
    expiresAt: committed.credential.expires,
    newRefreshFingerprint: hashOAuthRefreshCredential({
      provider: cred.provider,
      refresh: committed.credential.refresh,
    }).slice(0, 12),
  });
  return {
    apiKey: await buildOAuthApiKey(committed.credential.provider, committed.credential),
    newCredentials: committed.credential, // secret-scan-ok: runtime credential object
  };
}

async function refreshOAuthTokenWithLock(params: RefreshOAuthTokenParams): Promise<{
  apiKey: string;
  newCredentials: OAuthCredentials; // secret-scan-ok: type-only credential shape
} | null> {
  const failureScope = {
    storeIdentity: resolveAuthProfileStoreIdentity(params.agentDir),
    profileId: params.profileId,
  };
  const deadline = createReactiveOAuthRefreshDeadline();
  const owner = startOAuthRefreshOwner({
    scope: failureScope,
    callerDeadline: deadline.callerDeadline,
    task: async () => await refreshOAuthTokenOwned(params, failureScope, deadline),
  });
  if (owner.status === "already_in_flight") {
    const first = await Promise.race([
      owner.operation.then(
        () => "settled" as const,
        () => "settled" as const,
      ),
      owner.callerDeadline.then(() => "deadline" as const),
    ]);
    if (first === "settled") {
      return await refreshOAuthTokenWithLock(params);
    }
    throw inFlightOAuthRefreshError({
      provider: params.provider,
      profileId: params.profileId,
    });
  }
  void owner.operation.then(deadline.settle, deadline.settle);
  const first = await Promise.race([
    owner.operation.then(
      (result) => ({ kind: "result" as const, result }),
      (error: unknown) => ({ kind: "error" as const, error }),
    ),
    deadline.callerDeadline.then((error) => ({ kind: "timeout" as const, error })),
  ]);
  if (first.kind === "result") {
    return first.result;
  }
  if (first.kind === "error") {
    throw first.error;
  }
  throw inFlightOAuthRefreshError({
    provider: params.provider,
    profileId: params.profileId,
    cause: first.error,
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
  if (!isCredentialExtensionInstalled(storedCred)) {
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
    provider: storedCred.provider,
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

/** The Vault reader for an account's key, asking as the provider that holds it (`secretProviderForProfile`). */
export function vaultResolverForProfileSecret(provider: string): VaultSecretRefResolver {
  const integrationId = `provider:${provider.trim().toLowerCase()}`;
  return createVaultSecretRefResolver({
    principalType: "integration",
    principalId: integrationId,
    consumer: integrationId,
    purpose: "provider authentication",
  });
}

async function resolveProfileSecretString(params: {
  profileId: string;
  provider: string;
  value: string | undefined;
  valueRef: unknown;
  refDefaults: SecretDefaults | undefined;
  configForRefResolution: PlayerOneConfig;
  cache: SecretRefResolveCache;
  inlineFailureMessage: string;
  refFailureMessage: string;
}): Promise<string | undefined> {
  const vaultResolver = vaultResolverForProfileSecret(params.provider);
  const resolveRef = async (ref: SecretRef, failureMessage: string): Promise<string | undefined> => {
    // A reference to the environment is not a connection (operator,
    // 2026-11-13): a key in the environment is only ever imported, so dispatch
    // never reads one through a profile. The store drops such a profile on
    // load (credential-state.ts environmentReferenceOf); this holds for one
    // handed in from anywhere else.
    if (ref.source === "env") {
      log.debug("auth profile secret is an environment reference, which is not a connection", {
        profileId: params.profileId,
        provider: params.provider,
      });
      return undefined;
    }
    try {
      return await resolveSecretRefString(ref, {
        config: params.configForRefResolution,
        env: process.env,
        cache: params.cache,
        vaultResolver,
      });
    } catch (err) {
      log.debug(failureMessage, {
        profileId: params.profileId,
        provider: params.provider,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  };

  let resolvedValue = params.value?.trim();
  if (resolvedValue) {
    const inlineRef = coerceSecretRef(resolvedValue, params.refDefaults);
    if (inlineRef) {
      resolvedValue = await resolveRef(inlineRef, params.inlineFailureMessage);
    }
  }

  const explicitRef = coerceSecretRef(params.valueRef, params.refDefaults);
  if (!resolvedValue && explicitRef) {
    resolvedValue = await resolveRef(explicitRef, params.refFailureMessage);
  }

  return resolvedValue;
}

const missingRouterParentLogged = new Set<string>();

/** For tests: reset the one-shot missing-parent warning deduplication set. */
export function resetMissingRouterParentLogForTests(): void {
  missingRouterParentLogged.clear();
}

/** A router account's copied key belongs to the router connection, not the upstream service. */
export function secretProviderForProfile(store: AuthProfileStore, cred: AuthProfileCredential): string {
  if (!isVirtualAccountCredential(cred)) {
    return cred.provider;
  }
  const parent = store.profiles[cred.via.connectionProfileId];
  return parent?.provider?.trim() || cred.via.adapter.trim() || cred.provider;
}

/** Whether `parent` is a non-virtual router connection belonging to `adapterId`. */
function isRouterConnectionParentForAdapter(parent: AuthProfileCredential, adapterId: string): boolean {
  if (parent.type !== "api_key" || isVirtualAccountCredential(parent)) {
    return false;
  }
  const wantAdapter = adapterId.trim().toLowerCase();
  const parentProvider = parent.provider.trim().toLowerCase();
  if (!wantAdapter || !parentProvider) {
    return false;
  }
  if (parentProvider === wantAdapter) {
    return true;
  }
  try {
    const rec = getProvider(parentProvider);
    if (rec?.type?.trim().toLowerCase() === wantAdapter) {
      return true;
    }
    if (rec?.type && getVirtualAccountAdapter(rec.type)?.id?.trim().toLowerCase() === wantAdapter) {
      return true;
    }
  } catch {
    // Providers store may be absent in isolated unit tests.
  }
  return getVirtualAccountAdapter(parentProvider)?.id?.trim().toLowerCase() === wantAdapter;
}

/**
 * Resolve the `api_key` credential source for a profile.
 *
 * Derived router accounts (`<provider>:via:<adapter>:<prefix>`) carry a copied `keyRef` from adapter sync,
 * but their parent connection profile (`cred.via.connectionProfileId`) is authoritative so replacing or
 * rotating the connection's client key takes effect immediately — including on installs whose on-disk
 * store already diverged before this fix (T-1212). Non-router profiles are returned untouched.
 *
 * - If the recorded parent exists and is a router connection for `cred.via.adapter`, uses the parent's credential.
 * - If the recorded parent exists but is NOT a router connection for `cred.via.adapter` (e.g. a direct upstream
 *   provider account), fails closed (`invalidParent: true`) and logs once.
 * - If the recorded parent is absent from `store`, falls back to the copied credential and logs once.
 */
export function apiKeySourceForProfile(
  store: AuthProfileStore,
  profileId: string,
  cred: AuthProfileCredential,
): { value: string | undefined; valueRef: unknown; fromParent: boolean; invalidParent?: boolean } {
  if (cred.type !== "api_key") {
    return { value: undefined, valueRef: undefined, fromParent: false };
  }
  if (!isVirtualAccountCredential(cred)) {
    return { value: cred.key, valueRef: cred.keyRef, fromParent: false };
  }
  const connectionProfileId = cred.via.connectionProfileId.trim();
  const parent = connectionProfileId ? store.profiles[connectionProfileId] : undefined;
  if (parent) {
    if (!isRouterConnectionParentForAdapter(parent, cred.via.adapter)) {
      const logKey = `invalid\0${profileId}\0${connectionProfileId}`;
      if (!missingRouterParentLogged.has(logKey)) {
        missingRouterParentLogged.add(logKey);
        log.warn(
          `router account ${profileId} references non-${cred.via.adapter} parent ${connectionProfileId}; refusing key resolution`,
        );
      }
      return { value: undefined, valueRef: undefined, fromParent: false, invalidParent: true };
    }
    if (
      parent.type === "api_key" &&
      (parent.keyRef !== undefined || (typeof parent.key === "string" && parent.key.trim().length > 0))
    ) {
      return { value: parent.key, valueRef: parent.keyRef, fromParent: true };
    }
  }
  const logKey = `${profileId}\0${connectionProfileId}`;
  if (!missingRouterParentLogged.has(logKey)) {
    missingRouterParentLogged.add(logKey);
    log.warn(
      `router account ${profileId} references missing parent connection ${connectionProfileId || "(none)"}; falling back to copied credential`,
    );
  }
  return { value: cred.key, valueRef: cred.keyRef, fromParent: false };
}

export async function resolveApiKeyForProfile(
  params: ResolveApiKeyForProfileParams,
): Promise<{ apiKey: string; provider: string; email?: string } | null> {
  const { cfg, store, profileId } = params;
  const cred = store.profiles[profileId];
  // A sign-in held on a computer holds no secret: it never resolves to a key.
  if (!cred || cred.type === "machine") {
    return null;
  }
  if (!mayCredentialExtensionServe(cred)) {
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
    const keySource = apiKeySourceForProfile(store, profileId, cred);
    const key = await resolveProfileSecretString({
      profileId,
      provider: secretProviderForProfile(store, cred),
      value: keySource.value,
      valueRef: keySource.valueRef,
      refDefaults,
      configForRefResolution,
      cache: refResolveCache,
      inlineFailureMessage: "failed to resolve inline auth profile api_key ref",
      refFailureMessage: "failed to resolve auth profile api_key ref",
    });
    if (!key) {
      return null;
    }
    bindRouterCredentialOfProfile({ store, profileId, value: key, cfg: configForRefResolution });
    return buildApiKeyProfileResult({ apiKey: key, provider: cred.provider, email: cred.email });
  }
  if (cred.type === "token") {
    const expiryState = resolveTokenExpiryState(cred.expires);
    if (expiryState === "expired" || expiryState === "invalid_expires") {
      return null;
    }
    const token = await resolveProfileSecretString({
      profileId,
      provider: secretProviderForProfile(store, cred),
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
    params.readOnly === true
      ? cred
      : ((await adoptNewerMainOAuthCredential({
          store,
          profileId,
          agentDir: params.agentDir,
          cred,
        })) ?? cred);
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

  if (params.readOnly === true) {
    return null;
  }

  try {
    const result = await refreshOAuthTokenWithLock({
      profileId,
      provider: storedOAuthCred.provider,
      agentDir: params.agentDir,
      ...(params.force ? { force: true } : {}),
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
    if (refreshed?.type === "oauth" && isCredentialExtensionInstalled(refreshed) && Date.now() < refreshed.expires) {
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
    const fallbackProfileId = params.exactProfile
      ? null
      : suggestOAuthProfileIdForLegacyDefault({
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
        if (mainCred?.type === "oauth" && isCredentialExtensionInstalled(mainCred) && Date.now() < mainCred.expires) {
          // Main agent has fresh credentials. Persist only through the locked
          // merge; an unlocked stale whole-store save could undo a rotation.
          await adoptNewerMainOAuthCredential({
            store: refreshedStore,
            profileId,
            agentDir: params.agentDir,
            cred: refreshed?.type === "oauth" ? refreshed : cred,
          });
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
    if (error instanceof FailoverError) {
      throw error;
    }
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
