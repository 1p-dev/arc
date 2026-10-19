import { sleepWithAbort } from "../infra/backoff.js";
import type { OAuthRefreshUpdate } from "./auth-profiles/profiles.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import {
  isDeadRefreshCredential,
  type OAuthRefreshHttpResult,
  OAuthRefreshRejectedError,
  OAuthRefreshResponseError,
  parseOAuthTokenGrant,
  readOAuthRefreshErrorCode,
  requestOAuthRefresh,
  requireStoredRefreshToken,
} from "./oauth-refresh-exchange.js";

// Refresh a Kimi Code subscription credential at our own seam (#14), with pi's
// wire contract (auth/oauth/kimi-coding.ts in @earendil-works/pi-ai 0.82.0): a
// form POST of client_id, grant_type and refresh_token to the token endpoint,
// answered by access_token, refresh_token and expires_in. Kimi rotates the
// refresh token.
//
// The endpoint is fixed. pi let KIMI_CODE_OAUTH_HOST or KIMI_OAUTH_HOST move
// it, but nothing in Player One ever set them, and a config write can set any
// environment variable the config env block does not refuse: honouring them
// would let that write send the refresh token to any host, over plain http.
// config/config-env-vars.ts refuses both names as well, for pi's own module.
export const KIMI_CODING_TOKEN_ENDPOINT = "https://auth.kimi.com/api/oauth/token";

/** Kimi Code's public OAuth client id (a public identifier, not a secret). */
export const KIMI_CODING_PUBLIC_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const LABEL = "Kimi Code";

// pi's retry, kept: three more attempts after 1, 2 and 4 s for a 429, a 5xx or
// a request that never got an answer. Bounded, and the caller's signal ends it.
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1000;
// Kimi answers a dead refresh token with 401. pi's own adapter also treated a
// bare 403 as dead; the evidence patch narrowed that to an explicit code, since
// a 403 alone does not prove the credential is gone, and that stays.
const DEAD_CREDENTIAL_STATUSES: ReadonlySet<number> = new Set([401]);

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export async function refreshKimiCodingTokens(params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<OAuthRefreshUpdate> {
  const refreshToken = requireStoredRefreshToken(params.credential, LABEL); // secret-scan-ok: runtime value
  const sleep = params.sleep ?? sleepWithAbort;

  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1), params.signal);
    }
    const retriesLeft = attempt < MAX_RETRIES;
    let response: OAuthRefreshHttpResult;
    try {
      response = await requestOAuthRefresh({
        url: KIMI_CODING_TOKEN_ENDPOINT,
        spendsCredential: true,
        init: {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({
            client_id: KIMI_CODING_PUBLIC_CLIENT_ID,
            grant_type: "refresh_token",
            refresh_token: refreshToken, // secret-scan-ok: runtime value on the wire
          }),
        },
        label: LABEL,
        ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });
    } catch (error) {
      // No answer at all: retry, unless the caller is the one who stopped it.
      // An answer the exchange already judged (a refused redirect, a 2xx whose
      // body never arrived and so spent the token) is never replayed.
      const judged = error instanceof OAuthRefreshRejectedError || error instanceof OAuthRefreshResponseError;
      if (!judged && retriesLeft && !params.signal?.aborted) {
        continue;
      }
      throw error;
    }

    if (response.ok) {
      const grant = parseOAuthTokenGrant(response.text, { label: LABEL, consumed: true, requireRefreshToken: true });
      return {
        access: grant.accessToken,
        refresh: grant.refreshToken ?? refreshToken, // secret-scan-ok: required above, kept for the type
        expires: (params.now ?? Date.now)() + grant.expiresInSeconds * 1000,
      };
    }

    const oauthErrorCode = readOAuthRefreshErrorCode(response.text);
    const credentialRejected = isDeadRefreshCredential({
      status: response.status,
      oauthErrorCode,
      terminalStatuses: DEAD_CREDENTIAL_STATUSES,
    });
    if (!credentialRejected && retriesLeft && isRetryableStatus(response.status)) {
      continue;
    }
    throw new OAuthRefreshRejectedError({
      label: LABEL,
      stage: "credential_exchange",
      status: response.status,
      ...(oauthErrorCode ? { oauthErrorCode } : {}),
      credentialRejected,
    });
  }
}
