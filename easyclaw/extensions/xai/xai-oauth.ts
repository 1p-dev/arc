// xAI OAuth credential refresh for the bundled xAI provider.
//
// Onboarding (obtaining the initial token) is driven by the Easy UI through the
// plugin's `onboard.oauth.*` RPCs, which write an `oauth` auth profile for the
// `xai` provider. Dispatch then resolves that profile generically (the access
// token is used as the bearer key against the xAI Responses API). The one piece
// that must live in the provider is the per-provider refresh: when the access
// token has expired, core auth-profile code calls `refreshOAuth(cred)` (wired
// in index.ts) so it can mint a new access token from the stored refresh token.
//
// We rediscover the token endpoint via xAI's OIDC discovery document on each
// refresh rather than persisting it on the credential. Refreshes are rare, the
// discovery fetch is cheap, and it keeps the stored credential shape identical
// to the other OAuth providers (access/refresh/expires/clientId).

import type { ResolvedOAuthCredential } from "openclaw/plugin-sdk/provider-auth";

const XAI_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_OAUTH_ISSUER = "https://auth.x.ai";
const XAI_OAUTH_DISCOVERY_URL = `${XAI_OAUTH_ISSUER}/.well-known/openid-configuration`;
const XAI_OAUTH_FETCH_TIMEOUT_MS = 30 * 1000;
const XAI_OAUTH_USER_AGENT = "openclaw-xai-oauth";

type XaiOAuthTokens = {
  access: string;
  refresh?: string;
  expires?: number;
};

function readStringRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// xAI's discovery + token endpoints must stay on an x.ai host; reject anything
// the discovery document points elsewhere so a hijacked document can't redirect
// the refresh token to an attacker-controlled endpoint.
function requireTrustedXaiOAuthEndpoint(endpoint: string, label: string): string {
  try {
    const url = new URL(endpoint);
    if (url.protocol === "https:" && (url.hostname === "x.ai" || url.hostname.endsWith(".x.ai"))) {
      return endpoint;
    }
  } catch {
    // fall through to throw
  }
  throw new Error(`xAI OAuth discovery returned untrusted ${label}`);
}

async function readJsonResponse(response: Response, context: string): Promise<unknown> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const record = readStringRecord(body);
    const errorText = record.error_description ?? record.error;
    throw new Error(
      `${context} failed (${response.status})${typeof errorText === "string" ? `: ${errorText}` : ""}`,
    );
  }
  return body;
}

async function fetchXaiTokenEndpoint(): Promise<string> {
  const response = await fetch(XAI_OAUTH_DISCOVERY_URL, {
    headers: { Accept: "application/json", "User-Agent": XAI_OAUTH_USER_AGENT },
    signal: AbortSignal.timeout(XAI_OAUTH_FETCH_TIMEOUT_MS),
  });
  const json = readStringRecord(await readJsonResponse(response, "xAI OAuth discovery"));
  const tokenEndpoint = json.token_endpoint;
  if (typeof tokenEndpoint !== "string") {
    throw new Error("xAI OAuth discovery response is missing token_endpoint");
  }
  return requireTrustedXaiOAuthEndpoint(tokenEndpoint, "token endpoint");
}

// RFC 6749 prefers expires_in (seconds from now). Fall back to the access
// token's JWT exp claim (seconds since epoch) when expires_in is absent.
function resolveExpiresMs(expiresIn: unknown, accessToken: string): number | undefined {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Date.now() + expiresIn * 1000;
  }
  const part = accessToken.split(".")[1];
  if (!part) {
    return undefined;
  }
  try {
    const payload = readStringRecord(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
    const exp = payload.exp;
    if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) {
      return exp * 1000;
    }
  } catch {
    // not a JWT / unparseable -- leave expiry undefined
  }
  return undefined;
}

function parseXaiTokenResponse(value: unknown): XaiOAuthTokens {
  const json = readStringRecord(value);
  const access = json.access_token;
  if (typeof access !== "string" || access.trim().length === 0) {
    throw new Error("xAI OAuth token response is missing access_token");
  }
  const refresh =
    typeof json.refresh_token === "string" && json.refresh_token.trim().length > 0
      ? json.refresh_token
      : undefined;
  const expires = resolveExpiresMs(json.expires_in, access);
  return { access, ...(refresh ? { refresh } : {}), ...(expires ? { expires } : {}) };
}

/**
 * Refresh an expired xAI OAuth access token using its refresh token.
 * Wired into the provider definition as `refreshOAuth` so core auth-profile
 * code can renew the credential without knowing xAI's OAuth specifics.
 */
export async function refreshXaiOAuthCredential(
  credential: ResolvedOAuthCredential, // secret-scan-ok
): Promise<ResolvedOAuthCredential> {
  const refreshToken = credential.refresh;
  if (!refreshToken) {
    throw new Error("xAI OAuth credential is missing refresh token");
  }
  const tokenEndpoint = await fetchXaiTokenEndpoint();
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": XAI_OAUTH_USER_AGENT,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: XAI_OAUTH_CLIENT_ID,
      refresh_token: refreshToken,
    }).toString(),
    signal: AbortSignal.timeout(XAI_OAUTH_FETCH_TIMEOUT_MS),
  });
  const tokens = parseXaiTokenResponse(await readJsonResponse(response, "xAI OAuth refresh"));
  return {
    ...credential,
    type: "oauth",
    provider: "xai",
    access: tokens.access,
    // xAI may rotate the refresh token; keep the previous one if it doesn't.
    refresh: tokens.refresh ?? refreshToken,
    ...(tokens.expires ? { expires: tokens.expires } : {}),
  };
}
