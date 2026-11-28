import { createHash, randomBytes } from "node:crypto";
import { withTimeout } from "../../infra/timeout.js";
import { normalizeScopes, secretValue } from "../byo-oauth/bundle.js";
import {
  accountEmailFromIdToken,
  RECONNECT_ERROR_CODES,
  type OAuthTokenResult,
} from "../byo-oauth/token-request.js";
import { readBoundedResponseText } from "../oauth-utils.js";
import type { CustomOAuthClientAuthMethod } from "./config.js";
import { guardedCustomOAuthRequest, type CustomOAuthFetchGuardOptions } from "./ssrf-fetch.js";

/**
 * OAuth 2.0 PKCE (S256 only), token exchange, refresh, and RFC 7009 revocation for custom OAuth.
 *
 * - PKCE verifiers live only in process memory (never written to `1p.db`), keyed by state,
 *   single-use, zeroed and deleted on take/expiry, and capped (`MAX_PKCE_ENTRIES`).
 * - Every token and revocation call enforces DNS-pinned public HTTPS on port 443 against the
 *   pinned `tokenHost` / `revocationHost` with redirects refused.
 * - Provider `error_description` text is never read or forwarded; only safe RFC 6749 error
 *   codes propagate.
 */

const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
export const MAX_PKCE_ENTRIES = 256;

const SAFE_ERROR_CODES = new Set([
  ...RECONNECT_ERROR_CODES,
  "invalid_request",
  "invalid_scope",
  "access_denied",
  "temporarily_unavailable",
]);

export type PkcePair = {
  codeVerifier: string; // secret-scan-ok: ephemeral PKCE verifier
  codeChallenge: string;
  codeChallengeMethod: "S256";
};

export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString("base64url"); // secret-scan-ok: ephemeral PKCE verifier
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

type StoredVerifier = {
  verifier: Buffer; // secret-scan-ok: ephemeral PKCE verifier
  expiresAt: number;
};

/**
 * In-memory, capped, single-use PKCE S256 verifier store keyed by OAuth state token.
 * After a gateway restart the verifier is absent and the callback fails closed cleanly
 * with `pkce_verifier_missing`, never exchanging the authorization code without it.
 */
export class CustomOAuthPkceStore {
  readonly #entries = new Map<string, StoredVerifier>();
  readonly #maxEntries: number;

  constructor(maxEntries = MAX_PKCE_ENTRIES) {
    this.#maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.#entries.size;
  }

  set(state: string, codeVerifier: string, expiresAt: number, now: number): void {
    this.prune(now);
    this.delete(state);
    if (this.#entries.size >= this.#maxEntries) {
      throw new Error("Too many custom OAuth sign-ins are already in progress. Wait a moment and try again.");
    }
    this.#entries.set(state, {
      verifier: Buffer.from(codeVerifier, "utf8"),
      expiresAt,
    });
  }

  take(state: string, now: number): string | undefined {
    const entry = this.#entries.get(state);
    if (!entry) {
      return undefined;
    }
    this.#entries.delete(state);
    try {
      if (entry.expiresAt <= now) {
        return undefined;
      }
      return entry.verifier.toString("utf8");
    } finally {
      entry.verifier.fill(0);
    }
  }

  delete(state: string): void {
    const entry = this.#entries.get(state);
    if (entry) {
      entry.verifier.fill(0);
      this.#entries.delete(state);
    }
  }

  prune(now: number): void {
    for (const [state, entry] of this.#entries) {
      if (entry.expiresAt <= now) {
        entry.verifier.fill(0);
        this.#entries.delete(state);
      }
    }
  }

  clear(): void {
    for (const entry of this.#entries.values()) {
      entry.verifier.fill(0);
    }
    this.#entries.clear();
  }
}

export type CustomOAuthTokenGrant =
  | { type: "authorization_code"; code: string; redirectUri: string; codeVerifier: string }
  | { type: "refresh_token"; refreshToken: string }; // secret-scan-ok: type definition only

function buildClientAuth(input: {
  clientId: string;
  clientSecret: string; // secret-scan-ok: trusted outbound token auth
  clientAuthMethod: CustomOAuthClientAuthMethod;
  body: URLSearchParams;
  headers: Record<string, string>;
}): void {
  if (input.clientAuthMethod === "basic") {
    const basic = Buffer.from(
      `${encodeURIComponent(input.clientId)}:${encodeURIComponent(input.clientSecret)}`,
      "utf8",
    ).toString("base64");
    input.headers.Authorization = `Basic ${basic}`;
    return;
  }
  input.body.set("client_id", input.clientId);
  input.body.set("client_secret", input.clientSecret); // secret-scan-ok: trusted token request
}

function parseTokenPayload(text: string): Record<string, unknown> {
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

export async function requestCustomOAuthToken(input: {
  deps?: CustomOAuthFetchGuardOptions;
  timeoutMs: number;
  tokenUrl: string;
  tokenHost: string;
  clientId: string;
  clientSecret: string; // secret-scan-ok: trusted token request
  clientAuthMethod: CustomOAuthClientAuthMethod;
  grant: CustomOAuthTokenGrant;
}): Promise<OAuthTokenResult> {
  const body = new URLSearchParams();
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
  };
  buildClientAuth({
    clientId: input.clientId,
    clientSecret: input.clientSecret, // secret-scan-ok: trusted outbound token auth
    clientAuthMethod: input.clientAuthMethod,
    body,
    headers,
  });
  if (input.grant.type === "authorization_code") {
    body.set("grant_type", "authorization_code");
    body.set("code", input.grant.code);
    body.set("redirect_uri", input.grant.redirectUri);
    body.set("code_verifier", input.grant.codeVerifier);
  } else {
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", input.grant.refreshToken); // secret-scan-ok: trusted refresh request
  }

  let response: Response;
  let text: string;
  try {
    ({ response, text } = await withTimeout(
      async (signal) => {
        const guarded = await guardedCustomOAuthRequest({
          url: input.tokenUrl,
          expectedHost: input.tokenHost,
          init: {
            method: "POST",
            headers,
            body: body.toString(),
          },
          timeoutMs: input.timeoutMs,
          signal,
          deps: input.deps,
        });
        try {
          return {
            response: guarded.response,
            text: await readBoundedResponseText(guarded.response),
          };
        } finally {
          await guarded.release();
        }
      },
      { timeoutMs: input.timeoutMs, label: "Custom OAuth token request" },
    ));
  } catch (error) {
    throw new Error(
      error instanceof Error && error.message === "oauth_response_too_large"
        ? error.message
        : "token_endpoint_unreachable",
      { cause: error },
    );
  }

  const payload = parseTokenPayload(text);
  if (!response.ok) {
    // Only RFC 6749 error codes propagate; provider error_description is intentionally ignored.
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

export async function revokeCustomOAuthToken(input: {
  deps?: CustomOAuthFetchGuardOptions;
  timeoutMs: number;
  revocationUrl: string;
  revocationHost: string;
  clientId: string;
  clientSecret: string; // secret-scan-ok: trusted revocation request
  clientAuthMethod: CustomOAuthClientAuthMethod;
  refreshToken: string; // secret-scan-ok: trusted revocation request
}): Promise<"revoked" | "failed"> {
  const body = new URLSearchParams({
    token: input.refreshToken, // secret-scan-ok: RFC 7009 revocation parameter
    token_type_hint: "refresh_token",
  });
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
  };
  buildClientAuth({
    clientId: input.clientId,
    clientSecret: input.clientSecret, // secret-scan-ok: trusted outbound token auth
    clientAuthMethod: input.clientAuthMethod,
    body,
    headers,
  });

  try {
    const ok = await withTimeout(
      async (signal) => {
        const guarded = await guardedCustomOAuthRequest({
          url: input.revocationUrl,
          expectedHost: input.revocationHost,
          init: {
            method: "POST",
            headers,
            body: body.toString(),
          },
          timeoutMs: input.timeoutMs,
          signal,
          deps: input.deps,
        });
        try {
          await readBoundedResponseText(guarded.response).catch(() => "");
          return guarded.response.ok;
        } finally {
          await guarded.release();
        }
      },
      { timeoutMs: input.timeoutMs, label: "Custom OAuth revocation request" },
    );
    return ok ? "revoked" : "failed";
  } catch {
    return "failed";
  }
}
