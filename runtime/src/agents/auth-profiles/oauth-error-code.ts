const ALLOWED_PROVIDER_OAUTH_ERROR_CODES = new Set([
  "access_denied",
  "api_error",
  "authentication_error",
  "insufficient_scope",
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_request_error",
  "invalid_scope",
  "invalid_token",
  "overloaded_error",
  "permission_error",
  "rate_limit_error",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_grant_type",
]);

function allowlistedOAuthErrorCode(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const code = value.trim().toLowerCase();
  if (code === "invalid_grant_error") {
    return "invalid_grant";
  }
  return allowed.has(code) ? code : undefined;
}

/**
 * The exact structured OAuth code in an error body, if `allowed` names it.
 * Reads the RFC 6749 shape (`{ error: "invalid_grant" }`) and the nested API
 * shape (`{ error: { code, type } }`), code before type, so an envelope type
 * never hides the verdict. Never infers a code from provider prose.
 */
export function readOAuthErrorCodeFromText(text: string, allowed: ReadonlySet<string>): string | undefined {
  if (!text) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const payload = parsed as Record<string, unknown>;
    const nested =
      payload.error && typeof payload.error === "object" ? (payload.error as Record<string, unknown>) : undefined;
    for (const candidate of [
      typeof payload.error === "string" ? payload.error : undefined,
      nested?.code,
      nested?.type,
      payload.code,
      payload.type,
    ]) {
      const code = allowlistedOAuthErrorCode(candidate, allowed);
      if (code) {
        return code;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * How long a provider's token endpoint may take to redeem a code.
 *
 * The browser gives up on any gateway call after 30 seconds, so an exchange
 * with no bound could still be running when the operator's screen had already
 * said it failed, and then succeed behind it. Half that window leaves the rest
 * of the connect (the account lookup, the store write) room to answer in time.
 */
export const OAUTH_EXCHANGE_TIMEOUT_MS = 15_000;

/** Why an exchange request threw, as the trail's code for it. */
export function exchangeNetworkCode(error: unknown): "request_timeout" | "network_error" {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? "request_timeout"
    : "network_error";
}

/** Read only an exact structured OAuth code; never infer one from provider prose. */
export async function readOAuthErrorCode(response: Response): Promise<string | undefined> {
  const text = await response.text().catch(() => "");
  return readOAuthErrorCodeFromText(text, ALLOWED_PROVIDER_OAUTH_ERROR_CODES);
}

/** Longest provider explanation a log line may carry. */
export const OAUTH_ERROR_DETAIL_MAX_CHARS = 160;

/**
 * Make provider prose safe for a durable log line: control characters and
 * whitespace runs folded to one space, any run that could be a credential
 * (a JWT, a key, a long opaque token) replaced, then cut to a fixed length.
 * A bearer or key prefix hides the token that follows it, and a `key=value`
 * pair hides the value. Over-redacting is the intended failure.
 */
export function sanitizeOAuthErrorDetail(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\b(?:bearer|basic)\s+\S+/gi, "[redacted]")
    .replace(/\b[\w-]*(?:token|secret|key|password|code|assertion)[\w-]*\s*[=:]\s*\S+/gi, "[redacted]")
    .replace(/\beyJ[\w.-]*/g, "[redacted]")
    .replace(/\b(?:sk|pk|rt|at|ghp|gho|ghu|ghs|ghr|xox[a-z])[-_][\w-]{6,}/gi, "[redacted]")
    .replace(/[A-Za-z0-9_\-.~+/=]{20,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > OAUTH_ERROR_DETAIL_MAX_CHARS
    ? `${cleaned.slice(0, OAUTH_ERROR_DETAIL_MAX_CHARS - 1)}\u2026`
    : cleaned;
}

/**
 * The provider's own explanation in a token endpoint error body
 * (`error_description`, or the nested API shape's `message`), sanitised.
 * Never the raw body: only these two string fields can reach a log.
 */
export function readOAuthErrorDetailFromText(text: string): string | undefined {
  if (!text) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const payload = parsed as Record<string, unknown>;
    const nested =
      payload.error && typeof payload.error === "object" ? (payload.error as Record<string, unknown>) : undefined;
    return sanitizeOAuthErrorDetail(payload.error_description) ?? sanitizeOAuthErrorDetail(nested?.message);
  } catch {
    return undefined;
  }
}
