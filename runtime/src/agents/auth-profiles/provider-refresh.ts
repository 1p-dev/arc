import { exchangeProviderOAuthCredential } from "../provider-oauth-refresh.js";
import { isOAuthExtensionInstalled } from "./extension-ready.js";
import { writeOAuthDiagnosticEvent } from "./oauth-debug-log.js";
import {
  describeOAuthRefreshExchangeError,
  hashOAuthRefreshCredential,
  type OAuthRefreshFailureDiagnostic,
} from "./oauth-refresh-failure.js";
import { applyOAuthRefreshPostPersistSideEffects } from "./oauth-refresh-post-persist.js";
import { refreshOAuthProfileWithLock, type RefreshOAuthProfileResult } from "./profiles.js";
import type { OAuthCredential } from "./types.js";

export type ProviderOAuthRefreshSource = "manual_refresh" | "proactive_refresh" | "reactive_rescue";

export type ProviderOAuthRefreshResult =
  | {
      status: "updated";
      store: Extract<RefreshOAuthProfileResult, { status: "updated" }>["store"];
      credential: OAuthCredential; // secret-scan-ok: post-persist runtime value
      freshIdToken?: string; // secret-scan-ok: exact provider response only
    }
  | {
      status: "exchange_failed";
      diagnostic: OAuthRefreshFailureDiagnostic;
      message: string;
    }
  | {
      status: "extension_not_installed";
    }
  | Exclude<RefreshOAuthProfileResult, { status: "updated" | "exchange_failed" }>;

function eventNames(source: ProviderOAuthRefreshSource): {
  attempt: "manual_refresh_attempt" | "proactive_refresh_attempt" | "reactive_rescue_attempt";
  failure: "manual_refresh_FAILED" | "proactive_refresh_FAILED" | "reactive_rescue_FAILED";
  success: "manual_refresh_success" | "proactive_refresh_success" | "reactive_rescue_success";
} {
  if (source === "manual_refresh") {
    return {
      attempt: "manual_refresh_attempt",
      failure: "manual_refresh_FAILED",
      success: "manual_refresh_success",
    };
  }
  if (source === "reactive_rescue") {
    return {
      attempt: "reactive_rescue_attempt",
      failure: "reactive_rescue_FAILED",
      success: "reactive_rescue_success",
    };
  }
  return {
    attempt: "proactive_refresh_attempt",
    failure: "proactive_refresh_FAILED",
    success: "proactive_refresh_success",
  };
}

function safeFailureMessage(provider: string, diagnostic: OAuthRefreshFailureDiagnostic): string {
  const suffix = `${diagnostic.httpStatus ? `HTTP ${diagnostic.httpStatus}, ` : ""}code ${diagnostic.code}`;
  if (diagnostic.code === "refresh_not_supported") {
    return `OAuth refresh is not supported for provider ${provider}`;
  }
  if (
    diagnostic.code === "invalid_response_json" ||
    diagnostic.code === "missing_access_token" ||
    diagnostic.code === "invalid_refresh_token" ||
    diagnostic.code === "invalid_expires_in"
  ) {
    return `OAuth refresh returned an invalid response (${suffix})`;
  }
  if (diagnostic.httpStatus !== undefined) {
    return `OAuth refresh request failed (${suffix})`;
  }
  return `OAuth refresh exchange failed (${suffix})`;
}

/**
 * Persist a provider refresh through the shared two-phase state machine, then
 * project CLI credentials and signal cache invalidation only after commit.
 */
export async function refreshProviderOAuthProfile(params: {
  profileId: string;
  provider: string;
  source: ProviderOAuthRefreshSource;
  agentDir?: string;
  bootstrapCredential?: {
    profileId: string;
    credential: OAuthCredential; // secret-scan-ok: add-only external seed
  };
  force?: boolean;
}): Promise<ProviderOAuthRefreshResult> {
  if (!isOAuthExtensionInstalled(params.provider)) {
    return { status: "extension_not_installed" };
  }
  const events = eventNames(params.source);
  let oldRefreshFingerprint = "NONE";
  let freshIdToken: string | undefined;
  const result = await refreshOAuthProfileWithLock({
    profileId: params.profileId,
    provider: params.provider,
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    ...(params.bootstrapCredential // secret-scan-ok: add-only runtime credential
      ? { bootstrapCredential: params.bootstrapCredential } // secret-scan-ok: runtime credential object
      : {}),
    ...(params.force !== undefined ? { force: params.force } : {}),
    onPersisted: async ({ store, credential }) => {
      const newRefreshFingerprint = credential.refresh
        ? hashOAuthRefreshCredential({
            provider: credential.provider,
            refresh: credential.refresh,
          }).slice(0, 12)
        : "NONE";
      writeOAuthDiagnosticEvent(events.success, {
        source: params.source,
        profileId: params.profileId,
        provider: params.provider,
        oldRefreshFingerprint,
        newRefreshFingerprint,
        expiresAt: credential.expires,
      });
      await applyOAuthRefreshPostPersistSideEffects({
        provider: params.provider,
        profileId: params.profileId,
        store,
      });
    },
    exchange: async (credential, signal) => {
      oldRefreshFingerprint = hashOAuthRefreshCredential(credential).slice(0, 12);
      writeOAuthDiagnosticEvent(events.attempt, {
        source: params.source,
        profileId: params.profileId,
        provider: credential.provider,
        expiresInMinutes: Math.round((credential.expires - Date.now()) / 60_000),
        refreshFingerprint: oldRefreshFingerprint,
      });
      const refreshed = await exchangeProviderOAuthCredential({ credential, signal });
      freshIdToken =
        typeof refreshed.idToken === "string" && refreshed.idToken.trim()
          ? refreshed.idToken
          : typeof refreshed.id_token === "string" && refreshed.id_token.trim()
            ? refreshed.id_token
            : undefined;
      return refreshed;
    },
  });

  if (result.status === "exchange_failed") {
    const diagnostic = describeOAuthRefreshExchangeError(result.error);
    writeOAuthDiagnosticEvent(events.failure, {
      source: params.source,
      profileId: params.profileId,
      provider: params.provider,
      refreshFingerprint: oldRefreshFingerprint,
      status: diagnostic.httpStatus ?? "exchange_failed",
      code: diagnostic.code,
      httpStatus: diagnostic.httpStatus,
      providerMessage: diagnostic.detail,
      stage: "exchange",
    });
    return {
      status: "exchange_failed",
      diagnostic,
      message: safeFailureMessage(params.provider, diagnostic),
    };
  }

  if (result.status !== "updated") {
    writeOAuthDiagnosticEvent(events.failure, {
      source: params.source,
      profileId: params.profileId,
      provider: params.provider,
      refreshFingerprint: oldRefreshFingerprint,
      status: result.status,
      code: result.status,
      stage: "persist",
      persistStatus: result.status,
    });
    return result;
  }

  return { ...result, ...(freshIdToken ? { freshIdToken } : {}) };
}
