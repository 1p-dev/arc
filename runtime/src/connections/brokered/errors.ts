import { TimeoutError } from "../../infra/timeout.js";
import type { ConnectionClientErrorCode } from "../../plugins/types.js";
import { ConnectionFailure } from "../failures.js";

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<ConnectionClientErrorCode>([
  "reconnect_required",
  "invalid_connection",
  "wrong_instance",
  "instance_disabled",
  "unauthenticated",
  "host_not_verified",
  "invalid_handle",
  "invalid_request",
  "rate_limited",
  "provider_unavailable",
  "unavailable",
]);

const RECONNECT_CODES: ReadonlySet<ConnectionClientErrorCode> = new Set([
  "reconnect_required",
  "invalid_connection",
  "wrong_instance",
]);

/** Reads a structured ConnectionClientErrorCode from a thrown error without exposing raw error text. */
export function extractConnectionClientErrorCode(error: unknown): ConnectionClientErrorCode | undefined {
  if (TimeoutError.is(error)) {
    return "unavailable";
  }
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && KNOWN_ERROR_CODES.has(code)) {
    return code as ConnectionClientErrorCode;
  }
  return undefined;
}

export function isReconnectClientError(code?: ConnectionClientErrorCode): boolean {
  return code !== undefined && RECONNECT_CODES.has(code);
}

/** Safe, allow-listed error code for intent rows, logs, and status messages (never raw text). */
export function safeBrokeredErrorCode(error: unknown, fallback = "connection_failed"): string {
  const code = extractConnectionClientErrorCode(error);
  return code ?? fallback;
}

/** Maps a connection client failure on token projection to a safe runtime error (no token/blob leakage). */
export function toBrokeredRefreshError(error: unknown, adapter: string, label: string): Error {
  const code = extractConnectionClientErrorCode(error);
  if (isReconnectClientError(code)) {
    return new ConnectionFailure("needs_reconnect", `${label} connection needs to be reconnected`, adapter);
  }
  if (code === "instance_disabled") {
    return new Error(`One-click sign-in for ${label} is turned off for this installation.`);
  }
  if (
    code === "provider_unavailable" ||
    code === "unavailable" ||
    code === "rate_limited" ||
    code === "unauthenticated"
  ) {
    return new Error(`${label} sign-in is temporarily unavailable. Please try again.`);
  }
  return new Error(`Could not refresh ${label} sign-in. Please try again.`);
}
