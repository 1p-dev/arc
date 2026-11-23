import type { OAuthRefreshUpdate } from "./auth-profiles/profiles.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import {
  bufferedExpiry,
  isDeadRefreshCredential,
  OAuthRefreshRejectedError,
  OAuthRefreshResponseError,
  parseOAuthRefreshJson,
  readOAuthRefreshErrorCode,
  requestOAuthRefresh,
  requireHeaderSafeRefreshToken,
} from "./oauth-refresh-exchange.js";
import { COPILOT_OAUTH_CLIENT_ID, isHeaderSafeToken } from "./providers/github-copilot-api.js";
import { COPILOT_TOKEN_EXPIRY_BUFFER_MS, GITHUB_OAUTH_TOKEN_URL } from "./providers/github-copilot-device-flow.js";

/**
 * Refresh a GitHub Copilot sign-in made with Arc's OAuth App ("Sign in with GitHub",
 * `providers/github-copilot-device-flow.ts`): the app's user access token expires after eight hours, and GitHub trades
 * the refresh token for a new pair at its token endpoint, with no client secret for a device-flow token (GitHub's
 * docs, "Refreshing user access tokens", read 22 Nov 2026). GitHub rotates: the refresh token is spent by a 2xx, and
 * the old pair is refused from then on, so an unusable 2xx reads as consumed. GitHub answers a refused refresh with
 * HTTP 200 and an `error` (`bad_refresh_token` for one expired, revoked, already spent or made for another app), which
 * is the OAuth `invalid_grant` the refresh failure classifier knows: the person signs in again.
 */

const LABEL = "GitHub Copilot";
/** GitHub's code for a refresh token it will not take, read as OAuth's own. */
const GITHUB_DEAD_REFRESH_CODES: ReadonlySet<string> = new Set(["bad_refresh_token", "invalid_grant"]);

/** Whether a stored credential is a sign-in made with Arc's OAuth App, whose refresh this module makes. */
export function isArcCopilotSignIn(credential: { clientId?: string }): boolean {
  return credential.clientId === COPILOT_OAUTH_CLIENT_ID;
}

export async function refreshCopilotUserToken(params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<OAuthRefreshUpdate> {
  // It goes in a form body, but GitHub's tokens are header-safe ASCII; anything else is not one of them.
  const refreshToken = requireHeaderSafeRefreshToken(params.credential, LABEL); // secret-scan-ok: runtime value
  const response = await requestOAuthRefresh({
    url: GITHUB_OAUTH_TOKEN_URL,
    init: {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: COPILOT_OAUTH_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken, // secret-scan-ok: runtime value
      }),
    },
    label: LABEL,
    spendsCredential: true,
    ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!response.ok) {
    const oauthErrorCode = readOAuthRefreshErrorCode(response.text);
    throw new OAuthRefreshRejectedError({
      label: LABEL,
      stage: "credential_exchange",
      status: response.status,
      ...(oauthErrorCode ? { oauthErrorCode } : {}),
      credentialRejected: isDeadRefreshCredential({ status: response.status, oauthErrorCode }),
    });
  }
  const failure = { label: LABEL, consumed: true };
  const data = parseOAuthRefreshJson(response, failure);
  if (typeof data.error === "string") {
    const dead = GITHUB_DEAD_REFRESH_CODES.has(data.error);
    throw new OAuthRefreshRejectedError({
      label: LABEL,
      stage: "credential_exchange",
      status: response.status,
      ...(dead ? { oauthErrorCode: "invalid_grant" } : {}),
      credentialRejected: dead,
    });
  }
  const access = typeof data.access_token === "string" ? data.access_token.trim() : "";
  const refresh = typeof data.refresh_token === "string" ? data.refresh_token.trim() : "";
  if (!access || !isHeaderSafeToken(access)) {
    throw new OAuthRefreshResponseError({ ...failure, code: "missing_access_token" });
  }
  if (!refresh || !isHeaderSafeToken(refresh)) {
    throw new OAuthRefreshResponseError({ ...failure, code: "missing_refresh_token" });
  }
  if (typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
    throw new OAuthRefreshResponseError({ ...failure, code: "invalid_expires_in" });
  }
  const now = (params.now ?? Date.now)();
  return {
    access,
    refresh, // secret-scan-ok: the rotated refresh token GitHub returned
    expires: bufferedExpiry({
      expiresAtMs: now + data.expires_in * 1000,
      now,
      bufferMs: COPILOT_TOKEN_EXPIRY_BUFFER_MS,
      failure,
    }),
  };
}
