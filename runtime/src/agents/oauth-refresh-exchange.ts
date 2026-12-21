import { OAUTH_REFRESH_RECOGNIZED_CODES, OAUTH_REFRESH_TERMINAL_CODES } from "../canon/oauth-refresh-codes.js";
import { readBoundedResponseText } from "../connections/oauth-utils.js";
import { TimeoutError, withTimeout } from "../infra/timeout.js";
import { readOAuthErrorCodeFromText, readOAuthErrorDetailFromText } from "./auth-profiles/oauth-error-code.js";

/**
 * Shared plumbing for the runtime-owned OAuth refresh exchanges (#14).
 *
 * Whether a failed refresh is terminal (the credential is dead and the operator
 * has to sign in again) or transient (retried with backoff) is decided by
 * auth-profiles/oauth-refresh-failure.ts from typed fields on the thrown error.
 * Each handler fills those fields from the token endpoint's own status and
 * error code, read off a response it made itself. Before #14 the same evidence
 * was string-patched into pi-ai's compiled dist by
 * scripts/patch-pi-ai-oauth-urls.mjs, so a pi version bump could silently strip
 * it and turn every dead credential into an endless transient retry.
 *
 * The classifier reads, in order: `oauthRefreshCredentialConsumed === true`
 * (terminal), then the boolean `oauthRefreshCredentialRejected`. Both error
 * classes here always set the boolean, so no handler failure falls through to
 * guesswork. A network error or a deadline is thrown as it is and reads as
 * transient.
 */

/** Per-request budget when the caller passes no signal (pi used the same 30 s). */
export const OAUTH_REFRESH_REQUEST_TIMEOUT_MS = 30_000;

export type OAuthRefreshStage = "pre_exchange" | "credential_exchange";

/** The provider answered with a non-2xx status. */
export class OAuthRefreshRejectedError extends Error {
  readonly oauthRefreshStage: OAuthRefreshStage;
  readonly status: number;
  readonly oauthErrorCode?: string;
  /** Provider's own explanation, sanitised and bounded; only when a handler opts in. */
  readonly oauthErrorDetail?: string;
  readonly oauthRefreshCredentialRejected: boolean;

  constructor(params: {
    label: string;
    stage: OAuthRefreshStage;
    status: number;
    oauthErrorCode?: string;
    /** The error body, only to read its explanation from: bounded and sanitised, never kept whole. */
    detailFromBody?: string;
    credentialRejected: boolean;
  }) {
    // Never the response body: token endpoints echo account data in prose.
    super(`${params.label} OAuth token refresh failed (HTTP ${params.status})`);
    this.name = "OAuthRefreshRejectedError";
    this.oauthRefreshStage = params.stage;
    this.status = params.status;
    if (params.oauthErrorCode !== undefined) {
      this.oauthErrorCode = params.oauthErrorCode;
    }
    const detail = params.detailFromBody ? readOAuthErrorDetailFromText(params.detailFromBody) : undefined;
    if (detail !== undefined) {
      this.oauthErrorDetail = detail;
    }
    // Only a rejection of the refresh credential itself can be terminal: a
    // failed discovery request says nothing about the credential.
    this.oauthRefreshCredentialRejected = params.stage === "credential_exchange" && params.credentialRejected;
  }
}

/**
 * A 2xx the handler cannot use. On a provider that rotates refresh tokens the
 * old token may already be spent, so the failure must read as consumed
 * (terminal); on one that does not rotate it is an ordinary transient failure.
 */
export class OAuthRefreshResponseError extends Error {
  readonly code: string;
  readonly oauthRefreshCredentialConsumed: boolean;
  readonly oauthRefreshCredentialRejected: boolean;

  constructor(params: { label: string; code: string; consumed: boolean; cause?: unknown }) {
    super(
      `${params.label} OAuth token refresh returned an unusable response (code ${params.code})`,
      params.cause === undefined ? undefined : { cause: params.cause },
    );
    this.name = "OAuthRefreshResponseError";
    this.code = params.code;
    this.oauthRefreshCredentialConsumed = params.consumed;
    this.oauthRefreshCredentialRejected = params.consumed;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The canon refresh code in a token endpoint's error body, if it carries one.
 * The canon recognition set, not the connect flow's narrower allowlist, because
 * it holds the refresh verdicts OpenAI actually sends (invalid_refresh_token,
 * token_expired; #480).
 */
export function readOAuthRefreshErrorCode(text: string): string | undefined {
  return readOAuthErrorCodeFromText(text, OAUTH_REFRESH_RECOGNIZED_CODES);
}

/** True when the provider's answer proves this refresh credential is dead. */
export function isDeadRefreshCredential(params: {
  status: number;
  oauthErrorCode?: string;
  /**
   * Statuses the provider documents as a dead credential when the body names
   * no code. A recognised code always decides: a 401 saying invalid_client is
   * a client problem, not a dead refresh token.
   */
  terminalStatuses?: ReadonlySet<number>;
}): boolean {
  if (params.oauthErrorCode !== undefined) {
    return OAUTH_REFRESH_TERMINAL_CODES.has(params.oauthErrorCode);
  }
  return params.terminalStatuses?.has(params.status) ?? false;
}

export type OAuthRefreshHttpResult = {
  ok: boolean;
  status: number;
  text: string;
  /**
   * Whether the body may be the provider's JSON: its content type names JSON,
   * or it names none. A 2xx HTML page is an intercepting proxy or a captive
   * portal, not the token endpoint, so it cannot have spent a token.
   */
  json: boolean;
};

function isJsonContentType(response: Response): boolean {
  const contentType = response.headers.get("content-type");
  return contentType === null || /\bjson\b/i.test(contentType);
}

/**
 * A token response is a few hundred bytes. The body is read within
 * connections/oauth-utils.ts's 64 KiB cap, so a hostile or broken endpoint
 * cannot make the gateway buffer an unbounded answer. An oversized error body
 * is read as carrying no code; an oversized 2xx is an unusable answer and fails.
 */
async function readRefreshBody(response: Response): Promise<string> {
  try {
    return await readBoundedResponseText(response);
  } catch (error) {
    if (!response.ok && error instanceof Error && error.message === "oauth_response_too_large") {
      return "";
    }
    throw error;
  }
}

/**
 * One HTTP request to a provider's OAuth endpoint, the body read inside the same
 * deadline. A transport failure, the caller's abort or the deadline's
 * TimeoutError is thrown unchanged.
 *
 * A redirect is never followed. Node's fetch re-sends a POST body, refresh token
 * included, on a 307 or 308 to another origin, and follows https to plain http;
 * no token endpoint here redirects, so any 3xx is a transient failure before
 * the exchange, as a2a/signed-fetch.ts and backup/move/target.ts treat theirs.
 */
export async function requestOAuthRefresh(params: {
  url: string;
  init: RequestInit;
  label: string;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * True for a rotating provider's token request, where a 2xx means the old
   * refresh token is already spent: if its body then never arrives whole (a
   * deadline, a reset, an oversized answer), the failure reads as consumed,
   * not as a transient one that would replay the spent token.
   */
  spendsCredential?: boolean;
}): Promise<OAuthRefreshHttpResult> {
  const fetchFn = params.fetchFn ?? fetch;
  let answeredSuccess = false;
  try {
    return await withTimeout(
      async (signal) => {
        const response = await fetchFn(params.url, { ...params.init, redirect: "manual", signal });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => undefined);
          throw new OAuthRefreshRejectedError({
            label: params.label,
            stage: "pre_exchange",
            status: response.status,
            credentialRejected: false,
          });
        }
        const json = isJsonContentType(response);
        answeredSuccess = response.ok && json;
        return { ok: response.ok, status: response.status, text: await readRefreshBody(response), json };
      },
      {
        timeoutMs: params.timeoutMs ?? OAUTH_REFRESH_REQUEST_TIMEOUT_MS,
        label: `${params.label} OAuth token refresh`,
        ...(params.signal ? { signal: params.signal } : {}),
      },
    );
  } catch (error) {
    if (answeredSuccess && params.spendsCredential) {
      throw new OAuthRefreshResponseError({
        label: params.label,
        code: unreadableBodyCode(error),
        consumed: true,
        cause: error,
      });
    }
    throw error;
  }
}

/** The diagnostic code for a 2xx whose body never arrived whole. */
function unreadableBodyCode(error: unknown): string {
  if (error instanceof Error && error.message === "oauth_response_too_large") {
    return "invalid_response_json";
  }
  if (TimeoutError.is(error) || (error instanceof Error && /\b(?:timed?\s*out|abort)/i.test(error.message))) {
    return "request_timeout";
  }
  return "network_error";
}

/**
 * Parse a 2xx body as a JSON object, or fail as an unusable response: consumed
 * when the caller says a 2xx spends the token and the body was the provider's.
 */
export function parseOAuthRefreshJson(
  response: Pick<OAuthRefreshHttpResult, "text" | "json">,
  options: { label: string; consumed: boolean },
): Record<string, unknown> {
  const failure = { label: options.label, consumed: options.consumed && response.json };
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text);
  } catch {
    throw new OAuthRefreshResponseError({ ...failure, code: "invalid_response_json" });
  }
  const record = asRecord(parsed);
  if (!record) {
    throw new OAuthRefreshResponseError({ ...failure, code: "invalid_response_json" });
  }
  return record;
}

export type OAuthTokenGrant = {
  accessToken: string;
  /** Absent when the provider kept the current refresh token (RFC 6749 section 6). */
  refreshToken?: string;
  expiresInSeconds: number;
  scope?: string;
};

/** Read an RFC 6749 token response from a 2xx refresh exchange. */
export function parseOAuthTokenGrant(
  response: Pick<OAuthRefreshHttpResult, "text" | "json">,
  options: { label: string; consumed: boolean; requireRefreshToken: boolean },
): OAuthTokenGrant {
  const failure = { label: options.label, consumed: options.consumed && response.json };
  const data = parseOAuthRefreshJson(response, failure);
  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!accessToken) {
    throw new OAuthRefreshResponseError({ ...failure, code: "missing_access_token" });
  }
  if (data.refresh_token !== undefined && typeof data.refresh_token !== "string") {
    // Not invalid_refresh_token: that is the provider's verdict on the stored
    // token, and the diagnostic log would read it as one.
    throw new OAuthRefreshResponseError({ ...failure, code: "invalid_response_json" });
  }
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token.trim() : "";
  if (options.requireRefreshToken && !refreshToken) {
    throw new OAuthRefreshResponseError({ ...failure, code: "missing_refresh_token" });
  }
  const expiresIn = data.expires_in;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new OAuthRefreshResponseError({ ...failure, code: "invalid_expires_in" });
  }
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresInSeconds: expiresIn,
    ...(typeof data.scope === "string" ? { scope: data.scope } : {}),
  };
}

/**
 * The expiry to store for a token that lasts until `expiresAtMs`, set
 * `bufferMs` early so it is renewed before it lapses. A token with less than
 * twice the buffer left keeps half its remaining life instead: an expiry
 * already past would make the coordinator refuse the refresh as unusable
 * (auth-profiles/oauth.ts, profiles.ts) and sign out a credential that has just
 * worked, discarding a rotated token with it. A token already expired when it
 * arrives (a fast clock, a stale proxy) is an unusable answer.
 */
export function bufferedExpiry(params: {
  expiresAtMs: number;
  now: number;
  bufferMs: number;
  failure: { label: string; consumed: boolean };
}): number {
  const remaining = params.expiresAtMs - params.now;
  if (!(remaining > 0)) {
    throw new OAuthRefreshResponseError({ ...params.failure, code: "invalid_expires_in" });
  }
  return params.expiresAtMs - Math.min(params.bufferMs, remaining / 2);
}

/**
 * A stored refresh token that cannot be put on the wire at all. Only a new
 * sign-in fixes it, so it is terminal; the message never carries the token.
 */
export class OAuthRefreshStoredCredentialError extends Error {
  readonly oauthRefreshCredentialRejected = true;

  constructor(label: string) {
    super(`${label} OAuth credential holds a refresh token that cannot be sent`);
    this.name = "OAuthRefreshStoredCredentialError";
  }
}

/**
 * The stored refresh token for a request that carries it in a header. A control
 * character or a non-ASCII byte makes undici's Headers throw with the whole
 * header value, token included, in its message, which would then travel as the
 * refresh failure's cause; refuse it first, with a constant message.
 */
export function requireHeaderSafeRefreshToken(credential: { refresh?: string }, label: string): string {
  const token = requireStoredRefreshToken(credential, label); // secret-scan-ok: runtime value
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new OAuthRefreshStoredCredentialError(label);
  }
  return token;
}

/** The stored refresh token, or a plain error when the credential has none. */
export function requireStoredRefreshToken(credential: { refresh?: string }, label: string): string {
  const refreshToken = credential.refresh?.trim(); // secret-scan-ok: runtime value
  if (!refreshToken) {
    throw new Error(`${label} OAuth credential is missing refresh token`);
  }
  return refreshToken;
}
