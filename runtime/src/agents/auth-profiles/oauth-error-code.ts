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

function allowlistedOAuthErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const code = value.trim().toLowerCase();
  if (code === "invalid_grant_error") {
    return "invalid_grant";
  }
  return ALLOWED_PROVIDER_OAUTH_ERROR_CODES.has(code) ? code : undefined;
}

/** Read only an exact structured OAuth code; never infer one from provider prose. */
export async function readOAuthErrorCode(response: Response): Promise<string | undefined> {
  const text = await response.text().catch(() => "");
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
      const code = allowlistedOAuthErrorCode(candidate);
      if (code) {
        return code;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}
