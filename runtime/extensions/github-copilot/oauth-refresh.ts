import {
  bufferedExpiry,
  isDeadRefreshCredential,
  OAuthRefreshRejectedError,
  OAuthRefreshResponseError,
  parseOAuthRefreshJson,
  readOAuthRefreshErrorCode,
  requestOAuthRefresh,
  requireHeaderSafeRefreshToken,
  type ResolvedOAuthCredential,
} from "player-one/plugin-sdk/provider-sign-in";
import { isArcCopilotSignIn, refreshCopilotUserToken, type CopilotOAuthRefreshResult } from "./user-token-refresh.js";

// Refresh a GitHub Copilot OAuth credential at our own seam (#14), with pi's
// wire contract (auth/oauth/github-copilot.ts in @earendil-works/pi-ai 0.82.0).
// The stored "refresh" is the long-lived GitHub OAuth token from the device
// flow; refreshing trades it for a short-lived Copilot API token with a GET to
// api.<domain>/copilot_internal/v2/token, answered by { token, expires_at } in
// seconds. GitHub does not rotate its token in this exchange.
//
// pi then fetched the account's model list and stored it as availableModelIds.
// Nothing in the runtime reads that field, and a failure of that second request
// failed the whole refresh, so it is not made here; a stored value stays as it
// was. (The bundled github-copilot extension signs in with a token profile and
// exchanges per request in its own token.ts; this path serves stored oauth
// profiles.)

/** pi's editor identity for the token exchange, sent as pi sent it. */
const COPILOT_TOKEN_HEADERS = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
} as const;

const DEFAULT_DOMAIN = "github.com";
const LABEL = "GitHub Copilot";
const EXPIRES_BUFFER_MS = 5 * 60 * 1000;
// GitHub answers a revoked or expired GitHub token with 401 Bad credentials and
// no OAuth error code. 403 and 404 mean no Copilot seat or a wrong enterprise
// host, which a new sign-in would not fix, so they stay transient.
const DEAD_CREDENTIAL_STATUSES: ReadonlySet<number> = new Set([401]);

/** The host the credential's enterprise URL names, as pi read it, or undefined. */
function copilotEnterpriseDomain(enterpriseUrl: unknown): string | undefined {
  if (typeof enterpriseUrl !== "string" || !enterpriseUrl.trim()) {
    return undefined;
  }
  const trimmed = enterpriseUrl.trim();
  try {
    return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).hostname || undefined;
  } catch {
    return undefined;
  }
}

function copilotTokenEndpoint(domain: string): string {
  return `https://api.${domain}/copilot_internal/v2/token`;
}

export async function refreshGitHubCopilotTokens(params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<CopilotOAuthRefreshResult> {
  // A sign-in with Arc's own OAuth App refreshes at GitHub's token endpoint, rotating, with no Copilot token exchange.
  if (isArcCopilotSignIn(params.credential)) {
    return await refreshCopilotUserToken(params);
  }
  // It goes in the Authorization header, so it must be header-safe first.
  const githubToken = requireHeaderSafeRefreshToken(params.credential, LABEL); // secret-scan-ok: runtime value
  const domain = copilotEnterpriseDomain(params.credential.enterpriseUrl) ?? DEFAULT_DOMAIN;

  const response = await requestOAuthRefresh({
    url: copilotTokenEndpoint(domain),
    init: {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${githubToken}`, ...COPILOT_TOKEN_HEADERS },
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
      credentialRejected: isDeadRefreshCredential({
        status: response.status,
        oauthErrorCode,
        terminalStatuses: DEAD_CREDENTIAL_STATUSES,
      }),
    });
  }

  // The GitHub token is not spent by this exchange, so a bad 2xx is retryable.
  const failure = { label: LABEL, consumed: false };
  const data = parseOAuthRefreshJson(response, failure);
  const token = typeof data.token === "string" ? data.token.trim() : "";
  if (!token) {
    throw new OAuthRefreshResponseError({ ...failure, code: "missing_access_token" });
  }
  if (typeof data.expires_at !== "number" || !Number.isFinite(data.expires_at) || data.expires_at <= 0) {
    throw new OAuthRefreshResponseError({ ...failure, code: "invalid_expires_in" });
  }
  return {
    access: token,
    refresh: githubToken, // secret-scan-ok: the unchanged GitHub token
    // expires_at is absolute, so a fast local clock or a token issued close to
    // its end can leave less than the buffer: never store a past expiry.
    expires: bufferedExpiry({
      expiresAtMs: data.expires_at * 1000,
      now: (params.now ?? Date.now)(),
      bufferMs: EXPIRES_BUFFER_MS,
      failure,
    }),
  };
}

export async function refreshGitHubCopilotOAuthCredential(
  credential: ResolvedOAuthCredential, // secret-scan-ok: runtime provider input
  signal?: AbortSignal,
): Promise<CopilotOAuthRefreshResult> {
  return await refreshGitHubCopilotTokens({
    credential,
    ...(signal ? { signal } : {}),
  });
}
