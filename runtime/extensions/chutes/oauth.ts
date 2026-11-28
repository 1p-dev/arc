import { createHash, randomBytes } from "node:crypto";
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import type { ResolvedOAuthCredential } from "player-one/plugin-sdk/provider-sign-in";

export const CHUTES_OAUTH_ISSUER = "https://api.chutes.ai";
export const CHUTES_AUTHORIZE_ENDPOINT = `${CHUTES_OAUTH_ISSUER}/idp/authorize`;
export const CHUTES_TOKEN_ENDPOINT = `${CHUTES_OAUTH_ISSUER}/idp/token`;
export const CHUTES_USERINFO_ENDPOINT = `${CHUTES_OAUTH_ISSUER}/idp/userinfo`;

const DEFAULT_EXPIRES_BUFFER_MS = 5 * 60 * 1000;

export type ChutesPkce = { verifier: string; challenge: string };

export type ChutesUserInfo = {
  sub?: string;
  username?: string;
  created_at?: string;
};

export type ChutesOAuthAppConfig = {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes: string[];
};

export type ChutesStoredOAuth = OAuthCredentials & {
  clientId?: string;
  clientSecret?: string;
};

class ChutesOAuthRefreshResponseError extends Error {
  readonly oauthRefreshCredentialConsumed = true;

  constructor(code: string) {
    super(`Chutes token refresh returned an invalid response (code ${code})`);
    this.name = "ChutesOAuthRefreshResponseError";
  }
}

const CHUTES_OAUTH_ERROR_CODES = new Set([
  "access_denied",
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_scope",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_grant_type",
]);

const TERMINAL_CHUTES_REFRESH_ERROR_CODES = new Set([
  "invalid_grant",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
]);

class ChutesOAuthRefreshRequestError extends Error {
  readonly oauthRefreshStage = "credential_exchange" as const;
  readonly status: number;
  readonly oauthErrorCode?: string;
  readonly oauthRefreshCredentialRejected: boolean;

  constructor(params: { status: number; oauthErrorCode?: string }) {
    super(`Chutes OAuth token refresh failed (HTTP ${params.status})`);
    this.name = "ChutesOAuthRefreshRequestError";
    this.status = params.status;
    this.oauthErrorCode = params.oauthErrorCode;
    this.oauthRefreshCredentialRejected =
      params.oauthErrorCode !== undefined && TERMINAL_CHUTES_REFRESH_ERROR_CODES.has(params.oauthErrorCode);
  }
}

function readCanonicalChutesOAuthErrorCode(text: string): string | undefined {
  if (!text) {
    return undefined;
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    const error = (value as Record<string, unknown>).error;
    if (typeof error !== "string") {
      return undefined;
    }
    const code = error.trim().toLowerCase();
    return CHUTES_OAUTH_ERROR_CODES.has(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function consumedChutesRefreshResponseFailure(code: string): ChutesOAuthRefreshResponseError {
  return new ChutesOAuthRefreshResponseError(code);
}

export function generateChutesPkce(): ChutesPkce {
  const verifier = randomBytes(32).toString("hex");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function parseOAuthCallbackInput(
  input: string,
  expectedState: string,
): { code: string; state: string } | { error: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { error: "No input provided" };
  }

  // Manual flow must validate CSRF state; require URL (or querystring) that includes `state`.
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    // Code-only paste (common) is no longer accepted because it defeats state validation.
    if (!/\s/.test(trimmed) && !trimmed.includes("://") && !trimmed.includes("?") && !trimmed.includes("=")) {
      return { error: "Paste the full redirect URL (must include code + state)." };
    }

    // Users sometimes paste only the query string: `?code=...&state=...` or `code=...&state=...`
    const qs = trimmed.startsWith("?") ? trimmed : `?${trimmed}`;
    try {
      url = new URL(`http://localhost/${qs}`);
    } catch {
      return { error: "Paste the full redirect URL (must include code + state)." };
    }
  }

  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  if (!code) {
    return { error: "Missing 'code' parameter in URL" };
  }
  if (!state) {
    return { error: "Missing 'state' parameter. Paste the full redirect URL." };
  }
  if (state !== expectedState) {
    return { error: "OAuth state mismatch - possible CSRF attack. Please retry login." };
  }
  return { code, state };
}

function coerceExpiresAt(expiresInSeconds: number, now: number): number {
  const value = now + Math.max(0, Math.floor(expiresInSeconds)) * 1000 - DEFAULT_EXPIRES_BUFFER_MS;
  return Math.max(value, now + 30_000);
}

export async function fetchChutesUserInfo(params: {
  accessToken: string;
  fetchFn?: typeof fetch;
}): Promise<ChutesUserInfo | null> {
  const fetchFn = params.fetchFn ?? fetch;
  const response = await fetchFn(CHUTES_USERINFO_ENDPOINT, {
    headers: { Authorization: `Bearer ${params.accessToken}` },
  });
  if (!response.ok) {
    return null;
  }
  const data = (await response.json()) as unknown;
  if (!data || typeof data !== "object") {
    return null;
  }
  const typed = data as ChutesUserInfo;
  return typed;
}

export async function exchangeChutesCodeForTokens(params: {
  app: ChutesOAuthAppConfig;
  code: string;
  codeVerifier: string;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<ChutesStoredOAuth> {
  const fetchFn = params.fetchFn ?? fetch;
  const now = params.now ?? Date.now();

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: params.app.clientId,
    code: params.code,
    redirect_uri: params.app.redirectUri,
    code_verifier: params.codeVerifier,
  });
  if (params.app.clientSecret) {
    body.set("client_secret", params.app.clientSecret);
  }

  const response = await fetchFn(CHUTES_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Chutes token exchange failed: ${text}`);
  }

  const data = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };

  const access = data.access_token?.trim();
  const refresh = data.refresh_token?.trim();
  const expiresIn = data.expires_in ?? 0;

  if (!access) {
    throw new Error("Chutes token exchange returned no access_token");
  }
  if (!refresh) {
    throw new Error("Chutes token exchange returned no refresh_token");
  }

  const info = await fetchChutesUserInfo({ accessToken: access, fetchFn });

  return {
    access,
    refresh,
    expires: coerceExpiresAt(expiresIn, now),
    email: info?.username,
    accountId: info?.sub,
    clientId: params.app.clientId,
    ...(params.app.clientSecret ? { clientSecret: params.app.clientSecret } : {}), // secret-scan-ok
  } as unknown as ChutesStoredOAuth;
}

export async function refreshChutesTokens(params: {
  credential: ChutesStoredOAuth;
  fetchFn?: typeof fetch;
  now?: number;
  signal?: AbortSignal;
}): Promise<ChutesStoredOAuth> {
  const fetchFn = params.fetchFn ?? fetch;
  const now = params.now ?? Date.now();

  const refreshToken = params.credential.refresh?.trim();
  if (!refreshToken) {
    throw new Error("Chutes OAuth credential is missing refresh token");
  }

  const clientId = params.credential.clientId?.trim() ?? process.env.CHUTES_CLIENT_ID?.trim();
  if (!clientId) {
    throw new Error("Missing CHUTES_CLIENT_ID for Chutes OAuth refresh (set env var or re-auth).");
  }
  const clientSecret = params.credential.clientSecret?.trim() || process.env.CHUTES_CLIENT_SECRET?.trim() || undefined;

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
  });
  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const response = await fetchFn(CHUTES_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: params.signal,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new ChutesOAuthRefreshRequestError({
      status: response.status,
      oauthErrorCode: readCanonicalChutesOAuthErrorCode(text),
    });
  }

  let data: {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  try {
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw consumedChutesRefreshResponseFailure("invalid_response_json");
    }
    data = parsed as typeof data;
  } catch (error) {
    if (error instanceof ChutesOAuthRefreshResponseError) {
      throw error;
    }
    throw consumedChutesRefreshResponseFailure("invalid_response_json");
  }

  if (typeof data.access_token !== "string" || !data.access_token.trim()) {
    throw consumedChutesRefreshResponseFailure("missing_access_token");
  }
  if (data.refresh_token !== undefined && typeof data.refresh_token !== "string") {
    throw consumedChutesRefreshResponseFailure("invalid_refresh_token");
  }
  if (typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
    throw consumedChutesRefreshResponseFailure("invalid_expires_in");
  }

  const access = data.access_token.trim();
  const newRefresh = data.refresh_token?.trim();
  const expiresIn = data.expires_in;

  return {
    ...params.credential,
    access,
    // RFC 6749 section 6: new refresh token is optional; if present, replace old.
    refresh: newRefresh || refreshToken,
    expires: coerceExpiresAt(expiresIn, now),
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
  } as unknown as ChutesStoredOAuth;
}

export async function refreshChutesOAuthCredential(
  credential: ResolvedOAuthCredential, // secret-scan-ok: runtime provider input
  signal?: AbortSignal,
): Promise<{
  access: string;
  refresh: string;
  expires: number;
  clientId?: string;
  clientSecret?: string;
}> {
  const refreshed = await refreshChutesTokens({
    credential,
    ...(signal ? { signal } : {}),
  });
  return {
    access: refreshed.access,
    refresh: refreshed.refresh,
    expires: refreshed.expires,
    ...(refreshed.clientId ? { clientId: refreshed.clientId } : {}),
    ...(refreshed.clientSecret ? { clientSecret: refreshed.clientSecret } : {}), // secret-scan-ok: runtime value, no literal
  };
}
