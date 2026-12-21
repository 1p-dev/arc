import { createHash } from "node:crypto";
import { OAUTH_REFRESH_CREDENTIAL_HASH_SALT } from "../../canon/legacy-names.js";
import { OAUTH_REFRESH_RECOGNIZED_CODES, OAUTH_REFRESH_TERMINAL_CODES } from "../../canon/oauth-refresh-codes.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import { sanitizeOAuthErrorDetail } from "./oauth-error-code.js";
import { isTransientStreakNoticeDue } from "./oauth-transient-streak.js";
import type { OAuthRefreshFailureState, ResolvedOAuthCredential } from "./types.js";

const OAUTH_REFRESH_BACKOFF_MS = [60_000, 5 * 60_000, 25 * 60_000, 60 * 60_000] as const;
const terminalBlocks = resolveGlobalMap<string, OAuthRefreshFailureState>(
  Symbol.for("player-one.oauth-refresh-terminal-blocks.v1"),
);
type ActiveOAuthRefreshOwner = {
  operation: Promise<unknown>;
  callerDeadline: Promise<unknown>;
};

const activeRefreshOwners = resolveGlobalMap<string, ActiveOAuthRefreshOwner>(
  Symbol.for("player-one.oauth-refresh-active-owners.v2"),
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
  const previousAttempts = existing?.credentialHash === params.credentialHash ? existing.attemptCount : 0;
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

// Canon fact 1: both sets are owned by canon/oauth-refresh-codes.ts, where
// the #480 rationale (which codes are terminal and why invalid_token and
// authentication_error deliberately are not) lives with the data.
const STRUCTURED_OAUTH_REFRESH_ERROR_CODES = OAUTH_REFRESH_RECOGNIZED_CODES;
const TERMINAL_STRUCTURED_OAUTH_REFRESH_ERROR_CODES = OAUTH_REFRESH_TERMINAL_CODES;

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
function readStructuredOAuthRefreshErrorCode(value: unknown, seen: Set<object>, depth: number): string | undefined {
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

function collectRefreshErrorText(value: unknown, parts: string[], seen: Set<object>, depth: number): void {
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

function resolveRefreshHttpStatus(value: unknown, seen: Set<object>, depth: number): number | undefined {
  if (depth > 5 || value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    const match = value.match(/\bhttp(?:\s+status)?[:\s-]*(\d{3})\b/i);
    return match ? Number.parseInt(match[1], 10) : undefined;
  }
  if (typeof value !== "object" || seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const key of ["status", "statusCode"]) {
    const candidate = record[key];
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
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
    // The runtime's own exchanges (agents/oauth-refresh-exchange.ts) always
    // set this from the token endpoint's status and code, stage-gated so a
    // failed discovery can never read as a dead credential (#14).
    if (typeof record.oauthRefreshCredentialRejected === "boolean") {
      return record.oauthRefreshCredentialRejected;
    }
  }
  const code = readStructuredOAuthRefreshErrorCode(error, new Set(), 0);
  return code !== undefined && TERMINAL_STRUCTURED_OAUTH_REFRESH_ERROR_CODES.has(code);
}

export type OAuthRefreshFailureDiagnostic = {
  code: string;
  httpStatus?: number;
  /** The provider's own explanation, sanitised and bounded; only handlers that opt in set it. */
  detail?: string;
};

function readSafeOAuthErrorDetail(error: unknown): string | undefined {
  if (error !== null && typeof error === "object") {
    const detail = (error as Record<string, unknown>).oauthErrorDetail;
    // Cleaned again here: a log line never trusts the thrower to have sanitised.
    return sanitizeOAuthErrorDetail(detail);
  }
  return undefined;
}

/**
 * Reduce a provider error to safe, useful log fields.
 *
 * Token endpoints often embed account data or credentials in response text, so
 * the original message/body must never be copied into durable diagnostics.
 */
export function describeOAuthRefreshExchangeError(error: unknown): OAuthRefreshFailureDiagnostic {
  const structuredCode = readStructuredOAuthRefreshErrorCode(error, new Set(), 0);
  const parts: string[] = [];
  collectRefreshErrorText(error, parts, new Set(), 0);
  const text = parts.join("\n");
  const httpStatus = resolveRefreshHttpStatus(error, new Set(), 0);

  const detail = readSafeOAuthErrorDetail(error);
  const detailField = detail ? { detail } : {};
  if (structuredCode) {
    return { code: structuredCode, ...(httpStatus ? { httpStatus } : {}), ...detailField };
  }
  if (isTerminalOAuthRefreshExchangeError(error)) {
    return {
      code: "refresh_credential_rejected",
      ...(httpStatus ? { httpStatus } : {}),
      ...detailField,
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

/**
 * Stored format: the salt at the head of a refresh credential's fingerprint.
 * `oauthRefreshFailure` state in the auth-profile store is keyed by the
 * digest, so the salt keeps the spelling it was first written with for good
 * (operator ruling 45, private-repo/1p/plans/rename-player-one/PLAN.md). Declared in
 * `canon/legacy-names.ts`; pinned by `canon/held-stored-formats.test.ts`.
 */
export { OAUTH_REFRESH_CREDENTIAL_HASH_SALT };

/** One-way identity for durable state; no credential material is persisted. */
export function hashOAuthRefreshCredential(
  credential: Pick<ResolvedOAuthCredential, "provider" | "refresh">, // secret-scan-ok: hashed only
): string {
  return createHash("sha256")
    .update(`${OAUTH_REFRESH_CREDENTIAL_HASH_SALT}\0`, "utf8")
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
    Number.isFinite(state.attemptCount) && state.attemptCount > 0 ? Math.floor(state.attemptCount) : 1;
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
  if (typeof state.retryAt === "number" && Number.isFinite(state.retryAt) && state.retryAt > params.now) {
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
    sameCredential && (params.existing?.kind === "terminal" || params.existing?.terminalBeforeAttempt === true);
  const previousAttempts =
    sameCredential && Number.isFinite(params.existing?.attemptCount) && (params.existing?.attemptCount ?? 0) > 0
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
    // The checkpoint replaces the failure state for the attempt, so it carries
    // the run of failures through it: a failure after it continues that run.
    ...(sameCredential ? failureRunOf(params.existing) : {}),
  };
}

/** The run-of-failures fields a same-credential state hands on (#14). */
function failureRunOf(
  existing: OAuthRefreshFailureState | undefined,
): Pick<OAuthRefreshFailureState, "firstFailedAt" | "transientNoticeAt"> {
  if (!existing) {
    return {};
  }
  const notice = existing.transientNoticeAt === undefined ? {} : { transientNoticeAt: existing.transientNoticeAt };
  // A checkpoint with no run behind it is a first attempt: nothing has failed.
  if (existing.kind === "in_flight" && existing.firstFailedAt === undefined) {
    return notice;
  }
  // An older build's failure state has no firstFailedAt; its run counts from failedAt.
  const firstFailedAt = existing.firstFailedAt ?? existing.failedAt;
  return { ...(Number.isFinite(firstFailedAt) ? { firstFailedAt } : {}), ...notice };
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
    sameCredential && Number.isFinite(params.existing?.attemptCount) && (params.existing?.attemptCount ?? 0) > 0
      ? Math.floor(params.existing!.attemptCount)
      : 0;
  // The in-flight checkpoint already counted this exchange attempt.
  const attemptCount =
    sameCredential && params.existing?.kind === "in_flight" ? Math.max(1, previousAttempts) : previousAttempts + 1;
  // Once a provider says the credential is dead, a forced attempt that happens
  // to hit a network error must not reopen automatic retries for the same token.
  const terminal =
    params.forceTerminal ||
    isTerminalOAuthRefreshExchangeError(params.error) ||
    (sameCredential && (params.existing?.kind === "terminal" || params.existing?.terminalBeforeAttempt === true));
  const code = params.code ?? (terminal && sameCredential ? params.existing?.code : undefined);
  // The run of failures goes on for the same credential and starts now for a
  // new one. Once a transient run has lasted a day, the first failure past
  // that mark records the notice (oauth-transient-streak.ts announces it), and
  // the record travels with the run, so it is sent once.
  const run = sameCredential ? failureRunOf(params.existing) : {};
  const firstFailedAt = run.firstFailedAt ?? params.now;
  const kind = terminal ? "terminal" : "transient";
  const transientNoticeAt =
    run.transientNoticeAt ??
    (isTransientStreakNoticeDue({ kind, firstFailedAt, transientNoticeAt: undefined, now: params.now })
      ? params.now
      : undefined);

  return {
    credentialHash: params.credentialHash,
    kind,
    ...(terminal && code ? { code } : {}),
    attemptCount,
    failedAt: params.now,
    ...(terminal ? {} : { retryAt: params.now + calculateOAuthRefreshBackoffMs(attemptCount) }),
    firstFailedAt,
    ...(transientNoticeAt === undefined ? {} : { transientNoticeAt }),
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
