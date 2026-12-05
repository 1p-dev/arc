/**
 * `onboard.oauth.refresh`: force a refresh of a stored OAuth credential.
 *
 * A thin request handler over the gateway's provider runtime, deliberately. The
 * token exchange, the retry policy and the post-persist side effects belong to
 * `provider-refresh.ts` and `oauth-refresh-post-persist.ts`; what lives here is
 * resolving WHICH profile the operator meant -- an exact profile is required
 * once more than one account is connected -- and recollecting the account
 * metadata afterwards, which is optional and never fails the refresh.
 */

import { collectAndStoreAccount } from "./account-identity.js";
import type { Logger } from "./account-identity.js";
import { refreshProviderOAuthProfile } from "./provider-refresh.js";
import { loadAuthProfileStore } from "./store.js";

/**
 * Handle `onboard.oauth.refresh` RPC.
 *
 * Sends operator refresh intent to the runtime-owned provider dispatcher and
 * two-phase persistence coordinator.
 *
 * Params:
 * - provider: string (e.g. "anthropic", "openai-codex")
 * - profileId?: string (the exact account profile to refresh)
 * - profileName?: string (legacy exact suffix)
 */
export async function handleOnboardOAuthRefresh(params: {
  provider?: unknown;
  profileId?: unknown;
  profileName?: unknown;
  stateDir: string;
  log: Logger;
}): Promise<{ ok: true; profileId: string; expiresAt: string } | { ok: false; error: string }> {
  const { log } = params;

  const provider = typeof params.provider === "string" ? params.provider.trim() : "";
  if (!provider) {
    return { ok: false, error: "Missing provider" };
  }

  // This no-sync canonical read is only for choosing an unambiguous profile ID.
  // The locked helper below re-reads and validates the credential before exchange.
  const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  const requestedProfileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  const legacyProfileName = typeof params.profileName === "string" ? params.profileName.trim() : "";
  const providerProfiles = Object.entries(store.profiles)
    .filter(([, candidate]) => candidate.type === "oauth" && candidate.provider === provider)
    .map(([candidateId]) => candidateId);

  let profileId: string;
  if (requestedProfileId) {
    profileId = requestedProfileId;
  } else if (legacyProfileName) {
    profileId = `${provider}:${legacyProfileName}`;
  } else if (providerProfiles.length === 1) {
    // Backward compatibility for old clients that only sent the provider.
    profileId = providerProfiles[0];
  } else if (providerProfiles.length > 1) {
    return {
      ok: false,
      error: `Multiple OAuth credentials found for ${provider}; profileId is required`,
    };
  } else {
    return { ok: false, error: `No OAuth credential found for provider: ${provider}` };
  }

  log.info(`[oauth-refresh] Manual refresh requested profile=${profileId} provider=${provider}`);
  const replaced = await refreshProviderOAuthProfile({
    profileId,
    provider,
    source: "manual_refresh",
    force: true,
  });
  if (replaced.status !== "updated") {
    const error =
      replaced.status === "exchange_failed"
        ? replaced.message
        : replaced.status === "provider_mismatch"
          ? `OAuth credential ${profileId} no longer belongs to ${provider}`
          : replaced.status === "profile_not_found"
            ? `OAuth credential ${profileId} no longer exists`
            : replaced.status === "extension_not_installed"
              ? `The extension required for ${provider} sign-in is not installed`
              : replaced.status === "terminal_suppressed"
                ? "OAuth refresh requires reconnecting this provider account"
                : replaced.status === "retry_deferred"
                  ? "OAuth refresh is temporarily delayed; retry shortly"
                  : "Failed to write refreshed credential safely";
    const code = replaced.status === "exchange_failed" ? replaced.diagnostic.code : replaced.status;
    log.error(
      `[oauth-refresh] OAuth refresh failed profile=${profileId} provider=${provider} status=${replaced.status} code=${code}`,
    );
    return { ok: false, error };
  }

  const newCredential = replaced.credential; // secret-scan-ok: locked runtime result
  const newExpiresAt = new Date(newCredential.expires).toISOString();
  log.info(`[oauth-refresh] ${profileId} refreshed successfully (expires ${newExpiresAt})`);

  // Refresh the separately stored account identity/plan with this exact token.
  // The metadata write is compare-and-set under the auth-store lock, so a
  // concurrent newer rotation wins and cannot receive stale profile data.
  // Only an id_token returned by THIS exchange is eligible; an inherited stored
  // token may carry old plan claims, while fresh access is authoritative.
  // Best-effort: failures preserve last-good metadata and token-refresh success.
  await collectAndStoreAccount(
    profileId,
    {
      provider,
      access: newCredential.access,
      idToken: replaced.freshIdToken, // secret-scan-ok: gateway-sanitized runtime credential field
      credentialExpiresAt: newCredential.expires,
    },
    log,
  );

  return { ok: true, profileId, expiresAt: newExpiresAt };
}
