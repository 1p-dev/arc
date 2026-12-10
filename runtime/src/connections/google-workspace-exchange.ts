import { withTimeout } from "../infra/timeout.js";
import { optionalEmail, optionalText, type GoogleOAuthWebClient } from "./google-workspace-config.js";
import { fetchBoundedText } from "./oauth-utils.js";

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;

export class GoogleMissingScopesError extends Error {
  readonly missingScopes: readonly string[];

  constructor(missingScopes: readonly string[]) {
    super("missing_scopes");
    this.name = "GoogleMissingScopesError";
    this.missingScopes = [...missingScopes];
  }
}

type OAuthTokenResponse = {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
  scope?: unknown;
  error?: unknown;
};

function parseTokenResponse(text: string): OAuthTokenResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("token_exchange_failed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("token_exchange_failed");
  }
  return parsed as OAuthTokenResponse;
}

export async function exchangeGoogleAuthorisationCode(input: {
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  client: GoogleOAuthWebClient;
  code: string;
  callbackUrl: string;
  requestedScopes: string[];
}): Promise<{ accessToken: string; refreshToken: string; scopes: string[] }> {
  const body = new URLSearchParams({
    client_id: input.client.clientId,
    client_secret: input.client.clientSecret, // secret-scan-ok: trusted OAuth exchange
    code: input.code,
    redirect_uri: input.callbackUrl,
    grant_type: "authorization_code",
  });
  const { response, text } = await withTimeout(
    (signal) =>
      fetchBoundedText(
        input.fetch,
        GOOGLE_TOKEN_ENDPOINT,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        },
        signal,
      ),
    {
      timeoutMs: input.timeoutMs,
      label: "Google token exchange",
    },
  );
  const payload = parseTokenResponse(text);
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : "";
    if (["invalid_client", "invalid_grant", "redirect_uri_mismatch"].includes(code)) {
      throw new Error(code);
    }
    throw new Error("token_exchange_failed");
  }
  const accessToken = optionalText(payload.access_token, 32 * 1_024); // secret-scan-ok: short-lived token response
  const refreshToken = optionalText(payload.refresh_token, 32 * 1_024); // secret-scan-ok: durable token response
  const expiresIn = payload.expires_in;
  if (!refreshToken) {
    throw new Error("missing_refresh_token");
  }
  if (
    !accessToken ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > MAX_ACCESS_TOKEN_LIFETIME_SECONDS ||
    (payload.token_type !== undefined && payload.token_type !== "Bearer")
  ) {
    throw new Error("token_exchange_failed");
  }
  const returnedScopes =
    typeof payload.scope === "string"
      ? [
          ...new Set(
            payload.scope
              .split(/\s+/u)
              .map((scope) => scope.trim())
              .filter(Boolean),
          ),
        ].toSorted()
      : [...input.requestedScopes];
  const missingScopes = input.requestedScopes.filter((scope) => !returnedScopes.includes(scope));
  if (missingScopes.length > 0) {
    throw new GoogleMissingScopesError(missingScopes);
  }
  return { accessToken, refreshToken, scopes: returnedScopes };
}

export async function fetchGoogleAccountEmail(input: {
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  accessToken: string;
}): Promise<string | undefined> {
  try {
    const { response, text } = await withTimeout(
      (signal) =>
        fetchBoundedText(
          input.fetch,
          GOOGLE_USERINFO_ENDPOINT,
          { method: "GET", headers: { Authorization: `Bearer ${input.accessToken}` } },
          signal,
        ),
      {
        timeoutMs: input.timeoutMs,
        label: "Google account email",
      },
    );
    if (!response.ok) {
      return undefined;
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.email_verified === false) {
      return undefined;
    }
    return optionalEmail(parsed.email);
  } catch {
    return undefined;
  }
}

export async function revokeGoogleRefreshToken(input: {
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  refreshToken: string;
}): Promise<"confirmed" | "unconfirmed"> {
  try {
    const { response } = await withTimeout(
      (signal) =>
        fetchBoundedText(
          input.fetch,
          GOOGLE_REVOKE_ENDPOINT,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: input.refreshToken }).toString(), // secret-scan-ok: trusted revocation request
          },
          signal,
        ),
      {
        timeoutMs: input.timeoutMs,
        label: "Google token revocation",
      },
    );
    return response.ok ? "confirmed" : "unconfirmed";
  } catch {
    return "unconfirmed";
  }
}

export function serializeGoogleWebClient(client: GoogleOAuthWebClient, callbackUrl?: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      web: {
        client_id: client.clientId,
        client_secret: client.clientSecret, // secret-scan-ok: retained tenant Web client
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: GOOGLE_TOKEN_ENDPOINT,
        redirect_uris: callbackUrl ? [callbackUrl] : [],
      },
    }),
    "utf8",
  );
}
