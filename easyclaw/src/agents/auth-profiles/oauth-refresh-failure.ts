import { createHash } from "node:crypto";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import {
  isTerminalPiOAuthRefreshFailureMetadata,
  readPiOAuthRefreshFailureMetadata,
} from "../pi-oauth-refresh-failure.js";
import type { OAuthRefreshFailureState, ResolvedOAuthCredential } from "./types.js";

const OAUTH_REFRESH_BACKOFF_MS = [60_000, 5 * 60_000, 25 * 60_000, 60 * 60_000] as const;
const terminalBlocks = resolveGlobalMap<string, OAuthRefreshFailureState>(
  Symbol.for("openclaw.oauth-refresh-terminal-blocks.v1"),
);
type ActiveOAuthRefreshOwner = {
  operation: Promise<unknown>;
  callerDeadline: Promise<unknown>;
};

const activeRefreshOwners = resolveGlobalMap<string, ActiveOAuthRefreshOwner>(
  Symbol.for("openclaw.oauth-refresh-active-owners.v2"),
);

export type OAuthRefreshFailureScope = {
  storeIdentity: string;
  profileId: string;
};

function terminalBlockKey(scope: OAuthRefreshFailureScope): string {
  return `${scope.storeIdentity}\0${scope.profileId}`;
}

export function startOAuthRefreshOwner<T>(params: {
  scope: OAuthRefreshFailureScope;
  callerDeadline: Promise<unknown>;
  task: () => Promise<T>;
}):
  | { status: "started"; operation: Promise<T> }
  | {
      status: "already_in_flight";
      operation: Promise<unknown>;
      callerDeadline: Promise<unknown>;
    } {
  const key = terminalBlockKey(params.scope);
  const existing = activeRefreshOwners.get(key);
  if (existing) {
    return { status: "already_in_flight", ...existing };
  }
  const operation = Promise.resolve().then(params.task);
  const owner: ActiveOAuthRefreshOwner = {
    operation,
    callerDeadline: params.callerDeadline,
  };
  activeRefreshOwners.set(key, owner);
  void operation.then(
    () => {
      if (activeRefreshOwners.get(key) === owner) {
        activeRefreshOwners.delete(key);
      }
    },
    () => {
      if (activeRefreshOwners.get(key) === owner) {
        activeRefreshOwners.delete(key);
      }
    },
  );
  return { status: "started", operation };
}

export function markOAuthRefreshCredentialTerminal(params: {
  scope: OAuthRefreshFailureScope;
  credentialHash: string;
  failedAt: number;
  attemptCount?: number;
}): void {
  const key = terminalBlockKey(params.scope);
  const existing = terminalBlocks.get(key);
  const previousAttempts =
    existing?.credentialHash === params.credentialHash ? existing.attemptCount : 0;
  terminalBlocks.set(key, {
    credentialHash: params.credentialHash,
    kind: "terminal",
    attemptCount: params.attemptCount ?? previousAttempts + 1,
    failedAt: params.failedAt,
  });
}

export function clearOAuthRefreshCredentialTerminal(params: {
  scope: OAuthRefreshFailureScope;
  credentialHash?: string;
}): void {
  const key = terminalBlockKey(params.scope);
  const existing = terminalBlocks.get(key);
  if (!params.credentialHash || existing?.credentialHash === params.credentialHash) {
    terminalBlocks.delete(key);
  }
}

const STRUCTURED_OAUTH_REFRESH_ERROR_CODES = new Set([
  "access_denied",
  "api_error",
  "authentication_error",
  "exchange_failed",
  "insufficient_scope",
  "invalid_client",
  "invalid_expires_in",
  "invalid_grant",
  "invalid_refresh_token",
  "invalid_request",
  "invalid_request_error",
  "invalid_response_json",
  "invalid_scope",
  "invalid_token",
  "missing_access_token",
  "missing_refresh_token",
  "network_error",
  "overloaded_error",
  "permission_error",
  "provider_rejected",
  "rate_limit_error",
  "refresh_not_supported",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
  "request_timeout",
  "server_error",
  "temporarily_unavailable",
  "token_expired",
  "unauthorized_client",
  "unsupported_grant_type",
]);

const TERMINAL_STRUCTURED_OAUTH_REFRESH_ERROR_CODES = new Set([
  "invalid_grant",
  // OpenAI Codex answers a dead refresh token with 401 invalid_refresh_token
  // (#480, observed verbatim on tenant-1a2b3c4e). Absent from this set it
  // classified transient and retried hourly for eleven days. invalid_token and
  // authentication_error stay transient DELIBERATELY: on a refresh exchange
  // they are ambiguous between access-token and client-auth problems, and a
  // false terminal signs a live account out.
  "invalid_refresh_token",
  // OpenAI also answers an expired (rather than revoked) refresh token with
  // 401 token_expired -- captured live from auth.openai.com on 2026-08-20.
  // Same operator meaning: sign in again.
  "token_expired",
  "missing_refresh_token",
  "refresh_not_supported",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
]);

function normalizeStructuredOAuthRefreshErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const code = value.trim().toLowerCase();
  if (code === "invalid_grant_error") {
    return "invalid_grant";
  }
  return STRUCTURED_OAUTH_REFRESH_ERROR_CODES.has(code) ? code : undefined;
}

/** Read only exact typed/code fields; provider prose is never credential-death evidence. */
function readStructuredOAuthRefreshErrorCode(
  value: unknown,
  seen: Set<object>,
  depth: number,
): string | undefined {
  if (depth > 5 || value === null || typeof value !== "object" || seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const candidate of [
    record.oauthErrorCode,
    record.code,
    record.type,
    typeof record.error === "string" ? record.error : undefined,
  ]) {
    const code = normalizeStructuredOAuthRefreshErrorCode(candidate);
    if (code) {
      return code;
    }
  }
  for (const key of ["error", "diagnostic", "data", "response", "cause", "body"]) {
    const code = readStructuredOAuthRefreshErrorCode(record[key], seen, depth + 1);
    if (code) {
      return code;
    }
  }
  return undefined;
}

function collectRefreshErrorText(
  value: unknown,
  parts: string[],
  seen: Set<object>,
  depth: number,
): void {
  if (depth > 5 || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    parts.push(value);
    return;
  }
  if (typeof value !== "object" || seen.has(value)) {
    return;
  }
  seen.add(value);

  const record = value as Record<string, unknown>;
  for (const key of [
    "message",
    "error",
    "code",
    "error_description",
    "description",
    "body",
    "data",
    "response",
    "cause",
  ]) {
    collectRefreshErrorText(record[key], parts, seen, depth + 1);
  }
}

function resolveRefreshHttpStatus(
  value: unknown,
  seen: Set<object>,
  depth: number,
): number | undefined {
  if (depth > 5 || value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    const match = value.match(/\bhttp(?:\s+status)?[:\s-]*(\d{3})\b/i);
    return match ? Number.parseInt(match[1]!, 10) : undefined;
  }
  if (typeof value !== "object" || seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const key of ["status", "statusCode"]) {
    const candidate = record[key];
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  for (const key of ["message", "error", "body", "data", "response", "cause"]) {
    const status = resolveRefreshHttpStatus(record[key], seen, depth + 1);
    if (status !== undefined) {
      return status;
    }
  }
  return undefined;
}

/** True when this exact refresh credential must never be retried automatically. */
export function isTerminalOAuthRefreshExchangeError(error: unknown): boolean {
  if (error !== null && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (record.oauthRefreshCredentialConsumed === true) {
      return true;
    }
    if (typeof record.oauthRefreshCredentialRejected === "boolean") {
      return record.oauthRefreshCredentialRejected;
    }
  }
  const piEvidence = readPiOAuthRefreshFailureMetadata(error);
  if (piEvidence) {
    // Staged evidence is stronger than provider prose. Pre-exchange and
    // post-exchange failures do not prove rejection of the refresh credential,
    // even when a response body happens to contain terminal-looking words.
    return isTerminalPiOAuthRefreshFailureMetadata(piEvidence);
  }
  const code = readStructuredOAuthRefreshErrorCode(error, new Set(), 0);
  return code !== undefined && TERMINAL_STRUCTURED_OAUTH_REFRESH_ERROR_CODES.has(code);
}

export type OAuthRefreshFailureDiagnostic = {
  code: string;
  httpStatus?: number;
};

/**
 * Reduce a provider error to safe, useful log fields.
 *
 * Token endpoints often embed account data or credentials in response text, so
 * the original message/body must never be copied into durable diagnostics.
 */
export function describeOAuthRefreshExchangeError(error: unknown): OAuthRefreshFailureDiagnostic {
  const piEvidence = readPiOAuthRefreshFailureMetadata(error);
  const structuredCode =
    piEvidence?.oauthErrorCode ?? readStructuredOAuthRefreshErrorCode(error, new Set(), 0);
  const parts: string[] = [];
  collectRefreshErrorText(error, parts, new Set(), 0);
  const text = parts.join("\n");
  const httpStatus = piEvidence?.status ?? resolveRefreshHttpStatus(error, new Set(), 0);

  if (structuredCode) {
    return { code: structuredCode, ...(httpStatus ? { httpStatus } : {}) };
  }
  if (isTerminalOAuthRefreshExchangeError(error)) {
    return {
      code: "refresh_credential_rejected",
      ...(httpStatus ? { httpStatus } : {}),
    };
  }
  if (/\b(?:timed?\s*out|timeout|abort(?:ed)?)\b/i.test(text)) {
    return { code: "request_timeout", ...(httpStatus ? { httpStatus } : {}) };
  }
  if (httpStatus === 429) {
    return { code: "rate_limited", httpStatus };
  }
  if (httpStatus !== undefined && httpStatus >= 500) {
    return { code: "provider_unavailable", httpStatus };
  }
  if (/\b(?:network|fetch failed|econnreset|econnrefused|enotfound|eai_again)\b/i.test(text)) {
    return { code: "network_error", ...(httpStatus ? { httpStatus } : {}) };
  }
  if (httpStatus !== undefined) {
    return { code: "provider_rejected", httpStatus };
  }
  return { code: "exchange_failed" };
}

/** One-way identity for durable state; no credential material is persisted. */
export function hashOAuthRefreshCredential(
  credential: Pick<ResolvedOAuthCredential, "provider" | "refresh">, // secret-scan-ok: hashed only
): string {
  return createHash("sha256")
    .update("easy-oauth-refresh-v1\0", "utf8")
    .update(credential.provider.trim().toLowerCase(), "utf8")
    .update("\0", "utf8")
    .update(credential.refresh, "utf8") // secret-scan-ok: one-way hash input
    .digest("hex");
}

export type OAuthRefreshFailureGate =
  | { status: "allowed" }
  | { status: "terminal_suppressed"; attemptCount: number; failedAt: number }
  | { status: "retry_deferred"; attemptCount: number; retryAt: number };

/** Decide whether an automatic refresh may use this credential now. */
export function resolveOAuthRefreshFailureGate(params: {
  state: OAuthRefreshFailureState | undefined;
  credentialHash: string;
  now: number;
  force?: boolean;
  scope?: OAuthRefreshFailureScope;
}): OAuthRefreshFailureGate {
  const globalBlock = params.scope ? terminalBlocks.get(terminalBlockKey(params.scope)) : undefined;
  const state = globalBlock?.credentialHash === params.credentialHash ? globalBlock : params.state;
  if (state?.credentialHash !== params.credentialHash) {
    return { status: "allowed" };
  }
  const attemptCount =
    Number.isFinite(state.attemptCount) && state.attemptCount > 0
      ? Math.floor(state.attemptCount)
      : 1;
  // An in-flight checkpoint is proof that another owner may still spend, or
  // already have spent, this exact rotating credential. Even an operator-forced
  // retry must reconnect instead of replaying an ambiguous one-time token.
  if (state.kind === "in_flight") {
    return {
      status: "terminal_suppressed",
      attemptCount,
      failedAt: state.failedAt,
    };
  }
  if (params.force) {
    return { status: "allowed" };
  }
  if (state.kind === "terminal") {
    return {
      status: "terminal_suppressed",
      attemptCount,
      failedAt: state.failedAt,
    };
  }
  if (
    typeof state.retryAt === "number" &&
    Number.isFinite(state.retryAt) &&
    state.retryAt > params.now
  ) {
    return {
      status: "retry_deferred",
      attemptCount,
      retryAt: state.retryAt,
    };
  }
  return { status: "allowed" };
}

export function calculateOAuthRefreshBackoffMs(attemptCount: number): number {
  const normalized = Number.isFinite(attemptCount) ? Math.max(1, Math.floor(attemptCount)) : 1;
  return OAUTH_REFRESH_BACKOFF_MS[Math.min(normalized - 1, OAUTH_REFRESH_BACKOFF_MS.length - 1)];
}

/** Persisted before provider I/O so a crash cannot replay a one-time token. */
export function computeOAuthRefreshInFlightState(params: {
  existing: OAuthRefreshFailureState | undefined;
  credentialHash: string;
  attemptId: string;
  now: number;
}): OAuthRefreshFailureState {
  const sameCredential = params.existing?.credentialHash === params.credentialHash; // secret-scan-ok: hashes only
  const terminalBeforeAttempt =
    sameCredential &&
    (params.existing?.kind === "terminal" || params.existing?.terminalBeforeAttempt === true);
  const previousAttempts =
    sameCredential &&
    Number.isFinite(params.existing?.attemptCount) &&
    (params.existing?.attemptCount ?? 0) > 0
      ? Math.floor(params.existing!.attemptCount)
      : 0;
  return {
    credentialHash: params.credentialHash,
    kind: "in_flight",
    attemptId: params.attemptId,
    ...(terminalBeforeAttempt ? { terminalBeforeAttempt: true } : {}),
    ...(terminalBeforeAttempt && params.existing?.code ? { code: params.existing.code } : {}),
    attemptCount: previousAttempts + 1,
    failedAt: params.now,
  };
}

/** Compute persisted failure state without retaining the provider error. */
export function computeOAuthRefreshFailureState(params: {
  existing: OAuthRefreshFailureState | undefined;
  credentialHash: string;
  error: unknown;
  now: number;
  forceTerminal?: boolean;
  code?: OAuthRefreshFailureState["code"];
}): OAuthRefreshFailureState {
  const sameCredential = params.existing?.credentialHash === params.credentialHash; // secret-scan-ok: hashes only
  const previousAttempts =
    sameCredential &&
    Number.isFinite(params.existing?.attemptCount) &&
    (params.existing?.attemptCount ?? 0) > 0
      ? Math.floor(params.existing!.attemptCount)
      : 0;
  // The in-flight checkpoint already counted this exchange attempt.
  const attemptCount =
    sameCredential && params.existing?.kind === "in_flight"
      ? Math.max(1, previousAttempts)
      : previousAttempts + 1;
  // Once a provider says the credential is dead, a forced attempt that happens
  // to hit a network error must not reopen automatic retries for the same token.
  const terminal =
    params.forceTerminal ||
    isTerminalOAuthRefreshExchangeError(params.error) ||
    (sameCredential &&
      (params.existing?.kind === "terminal" || params.existing?.terminalBeforeAttempt === true));
  const code = params.code ?? (terminal && sameCredential ? params.existing?.code : undefined);

  return {
    credentialHash: params.credentialHash,
    kind: terminal ? "terminal" : "transient",
    ...(terminal && code ? { code } : {}),
    attemptCount,
    failedAt: params.now,
    ...(terminal ? {} : { retryAt: params.now + calculateOAuthRefreshBackoffMs(attemptCount) }),
  };
}

export const __testing = {
  clearTerminalBlocks(): void {
    terminalBlocks.clear();
  },
  activeOwnerCount(): number {
    return activeRefreshOwners.size;
  },
};
