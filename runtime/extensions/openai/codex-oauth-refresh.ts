import {
  deriveCodexAccountId,
  isDeadRefreshCredential,
  OAuthRefreshRejectedError,
  parseOAuthTokenGrant,
  readOAuthRefreshErrorCode,
  requestOAuthRefresh,
  requireStoredRefreshToken,
  type ResolvedOAuthCredential,
} from "player-one/plugin-sdk/provider-sign-in";

// Refresh a ChatGPT (OpenAI Codex) sign-in at our own seam (#14), with pi's
// wire contract (auth/oauth/openai-codex.ts in @earendil-works/pi-ai 0.82.0):
// a form POST of grant_type, refresh_token and the Codex public client id to
// auth.openai.com, answered by access_token, refresh_token and expires_in.
// OpenAI rotates the refresh token on every exchange.
export const OPENAI_CODEX_TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token";

/** The Codex CLI's public OAuth application id (a public identifier, not a secret). */
export const OPENAI_CODEX_PUBLIC_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

const LABEL = "OpenAI Codex";

export type OpenAICodexOAuthRefreshResult = {
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
};

/**
 * Exchange a Codex refresh token. A rejection is terminal on a canon dead-
 * credential code: OpenAI answers a dead token with 401 and
 * `{ error: { code: "invalid_refresh_token" | "token_expired" | "refresh_token_reused" } }`
 * (#480), or the RFC 6749 `{ error: "invalid_grant" }`. A bare 401 or 400 stays
 * transient, as it did under pi's adapter.
 */
export async function refreshOpenAICodexTokens(params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
  fetchFn?: typeof fetch;
  now?: number;
  signal?: AbortSignal;
}): Promise<OpenAICodexOAuthRefreshResult> {
  const refreshToken = requireStoredRefreshToken(params.credential, LABEL); // secret-scan-ok: runtime value
  // No proxy dispatcher is installed here, unlike the plugin hook this
  // replaced. Installing one is process-wide and outlives the refresh, so it
  // belongs to the run and login paths that already do it from the host's
  // environment (#14 review); every other refresh handler uses whatever is
  // installed, and so does this one.

  const response = await requestOAuthRefresh({
    url: OPENAI_CODEX_TOKEN_ENDPOINT,
    spendsCredential: true,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken, // secret-scan-ok: runtime value on the wire
        client_id: OPENAI_CODEX_PUBLIC_CLIENT_ID,
      }),
    },
    label: LABEL,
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

  const grant = parseOAuthTokenGrant(response, { label: LABEL, consumed: true, requireRefreshToken: true });
  // pi failed the whole refresh when the new access token carried no account
  // claim, after OpenAI had already spent the old refresh token. The account
  // does not change on a refresh, so the stored id stands in, and with neither
  // the rotated tokens are still kept: requests derive the id from the access
  // token anyway (codex-account-id.ts).
  const accountId = deriveCodexAccountId(grant.accessToken) ?? params.credential.accountId;
  return {
    access: grant.accessToken,
    refresh: grant.refreshToken ?? refreshToken, // secret-scan-ok: required above, kept for the type
    expires: (params.now ?? Date.now()) + grant.expiresInSeconds * 1000,
    ...(typeof accountId === "string" && accountId ? { accountId } : {}),
  };
}

export async function refreshOpenAICodexOAuthCredential(
  credential: ResolvedOAuthCredential, // secret-scan-ok: runtime provider input
  signal?: AbortSignal,
): Promise<OpenAICodexOAuthRefreshResult> {
  return await refreshOpenAICodexTokens({
    credential,
    ...(signal ? { signal } : {}),
  });
}
