import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export const OAUTH_DIAGNOSTIC_LOG_MAX_BYTES = 8 * 1024 * 1024;
const OAUTH_DIAGNOSTIC_WARNING_INTERVAL_MS = 5 * 60_000;
const OAUTH_DIAGNOSTIC_FILE_MODE = 0o600;

export type OAuthDiagnosticEventName =
  | "adopt_from_main"
  | "manual_refresh_attempt"
  | "manual_refresh_FAILED"
  | "manual_refresh_success"
  | "oauth_exchange_FAILED"
  | "proactive_refresh_attempt"
  | "proactive_refresh_FAILED"
  | "proactive_refresh_success"
  | "refresh_attempt"
  | "refresh_failure_state_persist_FAILED"
  | "refresh_FAILED"
  | "refresh_persist_FAILED"
  | "refresh_success";

export type OAuthDiagnosticFields = {
  source?:
    | "main_agent"
    | "manual_refresh"
    | "oauth_connect"
    | "proactive_refresh"
    | "reactive_refresh";
  profileId?: string;
  provider?: string;
  expiresAt?: number | string;
  expiresInMinutes?: number;
  refreshFingerprint?: string;
  oldRefreshFingerprint?: string;
  newRefreshFingerprint?: string;
  status?: number | string;
  code?: string;
  kind?: string;
  attemptCount?: number;
  retryAt?: number;
  httpStatus?: number;
  stage?: string;
  persistStatus?: string;
};

const EVENT_NAMES = new Set<OAuthDiagnosticEventName>([
  "adopt_from_main",
  "manual_refresh_attempt",
  "manual_refresh_FAILED",
  "manual_refresh_success",
  "oauth_exchange_FAILED",
  "proactive_refresh_attempt",
  "proactive_refresh_FAILED",
  "proactive_refresh_success",
  "refresh_attempt",
  "refresh_failure_state_persist_FAILED",
  "refresh_FAILED",
  "refresh_persist_FAILED",
  "refresh_success",
]);

const SOURCES = new Set([
  "main_agent",
  "manual_refresh",
  "oauth_connect",
  "proactive_refresh",
  "reactive_refresh",
]);
const STATUS_CODES = new Set([
  "exchange_failed",
  "profile_not_found",
  "provider_mismatch",
  "retry_deferred",
  "store_unavailable",
  "terminal_suppressed",
]);
const FAILURE_CODES = new Set([
  "access_denied",
  "api_error",
  "authentication_error",
  "credential_persist_failed",
  "exchange_failed",
  "failure_state_persist_failed",
  "insufficient_scope",
  "invalid_client",
  "invalid_expires_in",
  "invalid_grant",
  "invalid_request",
  "invalid_request_error",
  "invalid_refresh_token",
  "invalid_response_json",
  "invalid_scope",
  "invalid_token",
  "missing_access_token",
  "missing_refresh_token",
  "network_error",
  "overloaded_error",
  "permission_error",
  "profile_not_found",
  "provider_mismatch",
  "provider_rejected",
  "provider_unavailable",
  "rate_limit_error",
  "rate_limited",
  "refresh_credential_rejected",
  "refresh_not_supported",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "refresh_token_revoked",
  "request_timeout",
  "retry_deferred",
  "server_error",
  "store_unavailable",
  "temporarily_unavailable",
  "terminal_suppressed",
  "unauthorized_client",
  "unsupported_grant_type",
]);
const FAILURE_KINDS = new Set(["in_flight", "terminal", "transient"]);
const FAILURE_STAGES = new Set(["exchange", "persist"]);

const log = createSubsystemLogger("oauth-diagnostics");
const runtimeState = resolveGlobalSingleton(
  Symbol.for("openclaw.oauth-diagnostic-log-state.v1"),
  () => ({ lastWriteWarningAt: Number.NEGATIVE_INFINITY }),
);

function resolveLogPaths(): { active: string; backup: string } {
  const active = path.join(resolveStateDir(), "oauth-debug.log");
  return { active, backup: path.join(path.dirname(active), "oauth-debug.1.log") };
}

function sanitizeIdentifier(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    return undefined;
  }
  return /^[A-Za-z0-9._:@/-]+$/.test(value) ? value : undefined;
}

function sanitizeTimestamp(value: unknown): string | undefined {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    (typeof value === "string" && value.length > 64)
  ) {
    return undefined;
  }
  const parsed = typeof value === "number" ? value : Date.parse(value);
  const date = new Date(parsed);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function sanitizeFingerprint(value: unknown): string | undefined {
  if (value === "NONE" || value === "VAULT") {
    return value;
  }
  return typeof value === "string" && /^[a-f0-9]{12,16}$/.test(value) ? value : undefined;
}

function sanitizeHttpStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function sanitizeStatus(value: unknown): number | string | undefined {
  return (
    sanitizeHttpStatus(value) ??
    (typeof value === "string" && STATUS_CODES.has(value) ? value : undefined)
  );
}

function sanitizePositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000_000
    ? value
    : undefined;
}

function sanitizeEpochMilliseconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sanitizeDiagnosticFields(data: OAuthDiagnosticFields): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (typeof data.source === "string" && SOURCES.has(data.source)) fields.source = data.source;

  const profileId = sanitizeIdentifier(data.profileId, 160);
  if (profileId) fields.profileId = profileId;
  const provider = sanitizeIdentifier(data.provider, 64);
  if (provider) fields.provider = provider;

  const expiresAt = sanitizeTimestamp(data.expiresAt);
  if (expiresAt) fields.expiresAt = expiresAt;
  if (
    typeof data.expiresInMinutes === "number" &&
    Number.isFinite(data.expiresInMinutes) &&
    Math.abs(data.expiresInMinutes) <= 10_000_000
  ) {
    fields.expiresInMinutes = Math.round(data.expiresInMinutes);
  }

  for (const key of [
    "refreshFingerprint",
    "oldRefreshFingerprint",
    "newRefreshFingerprint",
  ] as const) {
    const fingerprint = sanitizeFingerprint(data[key]);
    if (fingerprint) fields[key] = fingerprint;
  }

  const status = sanitizeStatus(data.status);
  if (status !== undefined) fields.status = status;
  if (typeof data.code === "string" && FAILURE_CODES.has(data.code)) fields.code = data.code;
  if (typeof data.kind === "string" && FAILURE_KINDS.has(data.kind)) fields.kind = data.kind;
  const attemptCount = sanitizePositiveInteger(data.attemptCount);
  if (attemptCount !== undefined) fields.attemptCount = attemptCount;
  const retryAt = sanitizeEpochMilliseconds(data.retryAt);
  if (retryAt !== undefined) fields.retryAt = retryAt;
  const httpStatus = sanitizeHttpStatus(data.httpStatus);
  if (httpStatus !== undefined) fields.httpStatus = httpStatus;
  if (typeof data.stage === "string" && FAILURE_STAGES.has(data.stage)) fields.stage = data.stage;
  if (typeof data.persistStatus === "string" && STATUS_CODES.has(data.persistStatus)) {
    fields.persistStatus = data.persistStatus;
  }
  return fields;
}

function secureExistingRegularFile(filePath: string): fs.Stats | undefined {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) {
      throw new Error("OAuth diagnostic path is not a regular file");
    }
    fs.chmodSync(filePath, OAUTH_DIAGNOSTIC_FILE_MODE);
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function sanitizeExistingDiagnosticLine(line: string): string | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (parsed === null || typeof parsed !== "object") {
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    const event = record.event;
    const ts = sanitizeTimestamp(record.ts);
    if (typeof event !== "string" || !EVENT_NAMES.has(event as OAuthDiagnosticEventName) || !ts) {
      return undefined;
    }
    return `${JSON.stringify({
      ts,
      event,
      ...sanitizeDiagnosticFields(record as OAuthDiagnosticFields),
    })}\n`;
  } catch {
    return undefined;
  }
}

function readBoundedSanitizedTail(filePath: string, fileSize: number): string {
  const readBytes = Math.min(fileSize, OAUTH_DIAGNOSTIC_LOG_MAX_BYTES);
  if (readBytes <= 0) {
    return "";
  }
  const start = fileSize - readBytes;
  const buffer = Buffer.allocUnsafe(readBytes);
  const fd = fs.openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buffer, 0, readBytes, start);
  } finally {
    fs.closeSync(fd);
  }
  let tail = buffer.subarray(0, bytesRead).toString("utf8");
  if (start > 0) {
    const firstLineEnd = tail.indexOf("\n");
    if (firstLineEnd < 0) {
      return "";
    }
    tail = tail.slice(firstLineEnd + 1);
  }

  const retained: string[] = [];
  let retainedBytes = 0;
  const lines = tail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    const sanitized = sanitizeExistingDiagnosticLine(line);
    if (!sanitized) {
      continue;
    }
    const bytes = Buffer.byteLength(sanitized, "utf8");
    if (retainedBytes + bytes > OAUTH_DIAGNOSTIC_LOG_MAX_BYTES) {
      break;
    }
    retained.unshift(sanitized);
    retainedBytes += bytes;
  }
  return retained.join("");
}

function rewriteAsBoundedSanitizedBackup(params: {
  source: string;
  sourceSize: number;
  backup: string;
}): void {
  const retained = readBoundedSanitizedTail(params.source, params.sourceSize);
  fs.writeFileSync(params.backup, retained, {
    encoding: "utf8",
    flag: "w",
    mode: OAUTH_DIAGNOSTIC_FILE_MODE,
  });
  fs.chmodSync(params.backup, OAUTH_DIAGNOSTIC_FILE_MODE);
}

function appendDiagnosticLine(line: string): void {
  const { active, backup } = resolveLogPaths();
  fs.mkdirSync(path.dirname(active), { recursive: true, mode: 0o700 });
  const activeStat = secureExistingRegularFile(active);
  const backupStat = secureExistingRegularFile(backup);
  const bytes = Buffer.byteLength(line, "utf8");
  if (activeStat && activeStat.size + bytes > OAUTH_DIAGNOSTIC_LOG_MAX_BYTES) {
    rewriteAsBoundedSanitizedBackup({
      source: active,
      sourceSize: activeStat.size,
      backup,
    });
    fs.unlinkSync(active);
  } else if (backupStat && backupStat.size > OAUTH_DIAGNOSTIC_LOG_MAX_BYTES) {
    rewriteAsBoundedSanitizedBackup({
      source: backup,
      sourceSize: backupStat.size,
      backup,
    });
  }
  fs.appendFileSync(active, line, {
    encoding: "utf8",
    flag: "a",
    mode: OAUTH_DIAGNOSTIC_FILE_MODE,
  });
  fs.chmodSync(active, OAUTH_DIAGNOSTIC_FILE_MODE);
}

function warnWriteFailure(): void {
  try {
    const now = Date.now();
    if (now - runtimeState.lastWriteWarningAt < OAUTH_DIAGNOSTIC_WARNING_INTERVAL_MS) {
      return;
    }
    runtimeState.lastWriteWarningAt = now;
    log.warn("OAuth diagnostic log write failed", { code: "oauth_diagnostic_write_failed" });
  } catch {
    // Even the fallback logger is best-effort.
  }
}

/** Write one bounded, redacted OAuth diagnostic event to durable NDJSON. */
export function writeOAuthDiagnosticEvent(
  event: OAuthDiagnosticEventName,
  data: OAuthDiagnosticFields,
): void {
  try {
    if (!EVENT_NAMES.has(event)) {
      return;
    }
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...sanitizeDiagnosticFields(data),
    })}\n`;
    appendDiagnosticLine(line);
  } catch {
    // Diagnostics must never interrupt authentication or refresh.
    warnWriteFailure();
  }
}

export const __testing = {
  resetWarningRateLimit(): void {
    runtimeState.lastWriteWarningAt = Number.NEGATIVE_INFINITY;
  },
};
