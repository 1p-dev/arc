import type { OAuthRefreshUpdate } from "./auth-profiles/profiles.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import {
  bufferedExpiry,
  isDeadRefreshCredential,
  OAuthRefreshRejectedError,
  OAuthRefreshResponseError,
  parseOAuthRefreshJson,
  parseOAuthTokenGrant,
  readOAuthRefreshErrorCode,
  requestOAuthRefresh,
  requireStoredRefreshToken,
} from "./oauth-refresh-exchange.js";

// Refresh a Radius gateway credential at our own seam (#14), with pi's wire
// contract (auth/oauth/radius.ts and providers/radius.ts in
// @earendil-works/pi-ai 0.82.0). Radius publishes its OAuth endpoints: a GET to
// <gateway>/v1/oauth returns { tokenEndpoint, clientId, ... }, then a form POST
// of grant_type, client_id and refresh_token to that token endpoint returns
// access_token, an optional refresh_token, expires_in and scope. The runtime
// always loaded pi's provider with its default gateway, so that is the gateway.

export const RADIUS_DEFAULT_GATEWAY = "https://radius.pi.dev";
const LABEL = "Radius";
const EXPIRY_SKEW_MS = 60_000;

type RadiusTokenEndpoint = { tokenEndpoint: string; clientId: string };

/**
 * The refresh token goes wherever discovery points, so discovery may only point
 * at the gateway itself: https on the gateway's own origin, which also rules
 * out another host, an IP literal and a non-default port, and no userinfo.
 * Radius names https://radius.pi.dev/v1/oauth/token (read 2026-10-19), the
 * gateway's origin. pi trusted any answer.
 */
function isGatewayTokenEndpoint(endpoint: URL, gateway: string): boolean {
  return (
    endpoint.protocol === "https:" &&
    endpoint.origin === new URL(gateway).origin &&
    !endpoint.username &&
    !endpoint.password
  );
}

/** Discovery comes before any credential is presented, so it is never terminal. */
async function discoverTokenEndpoint(params: {
  gateway: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<RadiusTokenEndpoint> {
  const response = await requestOAuthRefresh({
    url: new URL("/v1/oauth", params.gateway).href,
    init: { method: "GET", headers: { accept: "application/json" } },
    label: LABEL,
    ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!response.ok) {
    throw new OAuthRefreshRejectedError({
      label: LABEL,
      stage: "pre_exchange",
      status: response.status,
      credentialRejected: false,
    });
  }
  const failure = { label: LABEL, consumed: false };
  const config = parseOAuthRefreshJson(response.text, failure);
  const clientId = typeof config.clientId === "string" ? config.clientId.trim() : "";
  let tokenEndpoint: URL | undefined;
  try {
    tokenEndpoint = typeof config.tokenEndpoint === "string" ? new URL(config.tokenEndpoint) : undefined;
  } catch {
    tokenEndpoint = undefined;
  }
  if (!clientId || !tokenEndpoint || !isGatewayTokenEndpoint(tokenEndpoint, params.gateway)) {
    throw new OAuthRefreshResponseError({ ...failure, code: "invalid_response_json" });
  }
  return { tokenEndpoint: tokenEndpoint.href, clientId };
}

export async function refreshRadiusTokens(params: {
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: runtime provider input
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  gateway?: string;
}): Promise<OAuthRefreshUpdate> {
  const refreshToken = requireStoredRefreshToken(params.credential, LABEL); // secret-scan-ok: runtime value
  const endpoint = await discoverTokenEndpoint({
    gateway: params.gateway ?? RADIUS_DEFAULT_GATEWAY,
    ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });

  const response = await requestOAuthRefresh({
    url: endpoint.tokenEndpoint,
    spendsCredential: true,
    init: {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: endpoint.clientId,
        refresh_token: refreshToken, // secret-scan-ok: runtime value on the wire
      }),
    },
    label: LABEL,
    ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!response.ok) {
    // Radius answers in the RFC 6749 shape; only a dead-credential code is terminal.
    const oauthErrorCode = readOAuthRefreshErrorCode(response.text);
    throw new OAuthRefreshRejectedError({
      label: LABEL,
      stage: "credential_exchange",
      status: response.status,
      ...(oauthErrorCode ? { oauthErrorCode } : {}),
      credentialRejected: isDeadRefreshCredential({ status: response.status, oauthErrorCode }),
    });
  }

  // Radius rotates its refresh token, so an unusable 2xx reads as consumed.
  const grant = parseOAuthTokenGrant(response.text, { label: LABEL, consumed: true, requireRefreshToken: false });
  const now = (params.now ?? Date.now)();
  return {
    access: grant.accessToken,
    // RFC 6749 section 6: an omitted refresh token means the current one stays valid.
    refresh: grant.refreshToken ?? refreshToken, // secret-scan-ok: runtime value
    expires: bufferedExpiry({
      expiresAtMs: now + grant.expiresInSeconds * 1000,
      now,
      bufferMs: EXPIRY_SKEW_MS,
      failure: { label: LABEL, consumed: true },
    }),
    ...(grant.scope !== undefined ? { scope: grant.scope } : {}),
  };
}
