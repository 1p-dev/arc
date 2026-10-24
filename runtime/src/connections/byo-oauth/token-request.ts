import { withTimeout } from "../../infra/timeout.js";
import { optionalEmail } from "../google-workspace-config.js";
import { fetchBoundedText } from "../oauth-utils.js";
import { normalizeScopes, secretValue } from "./bundle.js";

/**
 * One request to a provider's OAuth token endpoint, for the authorisation-code
 * exchange and for refresh alike. Errors are reduced to the RFC 6749 error
 * codes (or `token_exchange_failed`), so no provider description text travels
 * into logs, intents or chat cards.
 */

const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;

/** Error codes that mean the user has to reconnect, not retry. */
export const RECONNECT_ERROR_CODES = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "interaction_required",
  "consent_required",
  "login_required",
]);

const SAFE_ERROR_CODES = new Set([
  ...RECONNECT_ERROR_CODES,
  "invalid_request",
  "invalid_scope",
  "access_denied",
  "temporarily_unavailable",
]);

export type OAuthTokenGrant =
  | { type: "authorization_code"; code: string; redirectUri: string }
  | { type: "refresh_token"; refreshToken: string }; // secret-scan-ok: type only

export type OAuthTokenResult = {
  accessToken: string; // secret-scan-ok: short-lived
  expiresIn: number;
  refreshToken?: string; // secret-scan-ok: durable, written back to Vault
  /** Granted scopes; undefined when the provider reported none. */
  scopes?: string[];
  accountEmail?: string;
};

/**
 * The account named by an OpenID ID token, for the connection's label. The
 * token arrived over TLS from the token endpoint in the same response as the
 * access token, so the claim is read without signature verification: it is a
 * label, never an authorisation.
 */
export function accountEmailFromIdToken(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") {
    return undefined;
  }
  const segments = idToken.split(".");
  if (segments.length < 2 || !segments[1]) {
    return undefined;
  }
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
    return undefined;
  }
  const record = claims as Record<string, unknown>;
  for (const key of ["email", "preferred_username", "upn"]) {
    const email = optionalEmail(record[key]);
    if (email) {
      return email;
    }
  }
  return undefined;
}

function parsePayload(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("token_exchange_failed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("token_exchange_failed");
  }
  return parsed as Record<string, unknown>;
}

export async function requestOAuthToken(input: {
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  tokenUrl: string;
  clientId: string;
  clientSecret: string; // secret-scan-ok: trusted token request
  scopes?: readonly string[];
  grant: OAuthTokenGrant;
}): Promise<OAuthTokenResult> {
  const body = new URLSearchParams({
    client_id: input.clientId,
    client_secret: input.clientSecret, // secret-scan-ok: trusted token request
    ...(input.scopes?.length ? { scope: input.scopes.join(" ") } : {}),
    ...(input.grant.type === "authorization_code"
      ? { grant_type: "authorization_code", code: input.grant.code, redirect_uri: input.grant.redirectUri }
      : { grant_type: "refresh_token", refresh_token: input.grant.refreshToken }), // secret-scan-ok: trusted refresh request
  });
  let response: Response;
  let text: string;
  try {
    ({ response, text } = await withTimeout(
      (signal) =>
        fetchBoundedText(
          input.fetch,
          input.tokenUrl,
          {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
            redirect: "error",
          },
          signal,
        ),
      { timeoutMs: input.timeoutMs, label: "OAuth token request" },
    ));
  } catch (error) {
    throw new Error(
      error instanceof Error && error.message === "oauth_response_too_large"
        ? error.message
        : "token_endpoint_unreachable",
      { cause: error },
    );
  }
  const payload = parsePayload(text);
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : "";
    throw new Error(SAFE_ERROR_CODES.has(code) ? code : "token_exchange_failed");
  }
  const accessToken = secretValue(payload.access_token); // secret-scan-ok: short-lived token response
  const refreshToken = secretValue(payload.refresh_token); // secret-scan-ok: durable token response
  const expiresIn = payload.expires_in;
  if (
    !accessToken ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > MAX_ACCESS_TOKEN_LIFETIME_SECONDS ||
    (payload.token_type !== undefined &&
      (typeof payload.token_type !== "string" || payload.token_type.toLowerCase() !== "bearer"))
  ) {
    throw new Error("token_exchange_failed");
  }
  const scopes =
    typeof payload.scope === "string" ? normalizeScopes(payload.scope.split(/\s+/u).filter(Boolean)) : undefined;
  const accountEmail = accountEmailFromIdToken(payload.id_token);
  return {
    accessToken,
    expiresIn,
    ...(refreshToken ? { refreshToken } : {}),
    ...(scopes ? { scopes } : {}),
    ...(accountEmail ? { accountEmail } : {}),
  };
}

/**
 * The required scopes the grant lacks. A provider that reports no scopes (Box)
 * is not evidence of a gap, so it reports none. Microsoft may prefix a Graph
 * scope with its resource, so only the last path segment is compared.
 */
export function missingRequiredScopes(granted: readonly string[] | undefined, required: readonly string[]): string[] {
  if (!granted) {
    return [];
  }
  const held = new Set(granted.map((scope) => scope.slice(scope.lastIndexOf("/") + 1).toLowerCase()));
  return required.filter((scope) => !held.has(scope.toLowerCase()));
}

export function isReconnectError(error: unknown): boolean {
  return error instanceof Error && RECONNECT_ERROR_CODES.has(error.message);
}
