import fs from "node:fs";
import path from "node:path";
import { OAUTH_REFRESH_RECOGNIZED_CODES } from "../../canon/oauth-refresh-codes.js";
import { resolveStateDir } from "../../config/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { OAUTH_CONNECT_FAILURE_CODES, OAUTH_CONNECT_OUTCOMES } from "./oauth-connect-codes.js";
import { sanitizeOAuthErrorDetail } from "./oauth-error-code.js";

export const OAUTH_DIAGNOSTIC_LOG_MAX_BYTES = 8 * 1024 * 1024;
const OAUTH_DIAGNOSTIC_WARNING_INTERVAL_MS = 5 * 60_000;
const OAUTH_DIAGNOSTIC_FILE_MODE = 0o600;
/**
 * How long a rotated log is kept.
 *
 * Rotation preserves the previous file byte for byte, so a backup written by an
 * older build can still contain whatever that build logged, including provider
 * response bodies. Owner-only mode plus a bounded lifetime is the trade: long
 * enough to investigate an incident that unfolded over days, short enough that
 * pre-allowlist output does not sit on disk indefinitely.
 */
const OAUTH_DIAGNOSTIC_BACKUP_RETENTION_MS = 14 * 24 * 60 * 60_000;

export type OAuthDiagnosticEventName =
  | "adopt_from_main"
  | "manual_refresh_attempt"
  | "manual_refresh_FAILED"
  | "manual_refresh_success"
  | "oauth_connect_attempt"
  | "oauth_connect_FAILED"
  | "oauth_connect_success"
  | "oauth_exchange_FAILED"
  | "proactive_refresh_attempt"
  | "proactive_refresh_FAILED"
  | "proactive_refresh_success"
  | "reactive_rescue_attempt"
  | "reactive_rescue_FAILED"
  | "reactive_rescue_success"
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
    | "reactive_refresh"
    | "reactive_rescue";
  profileId?: string;
  /** The row an interactive sign-in was started from (reconnect intent). */
  originProfileId?: string;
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
  /** Provider explanation, already sanitised by the thrower and cleaned again here. */
  providerMessage?: string;
};

const EVENT_NAMES = new Set<OAuthDiagnosticEventName>([
  "adopt_from_main",
  "manual_refresh_attempt",
  "manual_refresh_FAILED",
  "manual_refresh_success",
  "oauth_connect_attempt",
  "oauth_connect_FAILED",
  "oauth_connect_success",
  "oauth_exchange_FAILED",
  "proactive_refresh_attempt",
  "proactive_refresh_FAILED",
  "proactive_refresh_success",
  "reactive_rescue_attempt",
  "reactive_rescue_FAILED",
  "reactive_rescue_success",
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
  "reactive_rescue",
]);
const STATUS_CODES = new Set<string>([
  // Where a completed interactive sign-in landed.
  ...OAUTH_CONNECT_OUTCOMES,
  "exchange_failed",
  "profile_not_found",
  "provider_mismatch",
  "retry_deferred",
  "store_unavailable",
  "terminal_suppressed",
]);
/**
 * Codes minted by the runtime's own refresh plumbing and status reporting,
 * never by a provider token endpoint -- so they are not part of the canon
 * vocabulary but must stay loggable here.
 */
const SYNTHETIC_FAILURE_CODES = [
  "credential_persist_failed",
  "failure_state_persist_failed",
  "profile_not_found",
  "provider_mismatch",
  "provider_unavailable",
  "rate_limited",
  "refresh_credential_rejected",
  "retry_deferred",
  "store_unavailable",
  "terminal_suppressed",
];
const FAILURE_CODES = new Set<string>([
  ...OAUTH_REFRESH_RECOGNIZED_CODES,
  ...SYNTHETIC_FAILURE_CODES,
  ...OAUTH_CONNECT_FAILURE_CODES,
]);
const FAILURE_KINDS = new Set(["in_flight", "terminal", "transient"]);
const FAILURE_STAGES = new Set(["exchange", "persist"]);

/** Test-only view: the canon vocabulary parity test asserts every recognized
 * refresh code stays visible here, because this allowlist silently drops
 * unknown codes from the diagnostic log (#480 was diagnosed from this log). */
export const __failureCodeAllowlist = FAILURE_CODES as ReadonlySet<string>;

const log = createSubsystemLogger("oauth-diagnostics");
const runtimeState = resolveGlobalSingleton(Symbol.for("player-one.oauth-diagnostic-log-state.v1"), () => ({
  lastWriteWarningAt: Number.NEGATIVE_INFINITY,
}));

function resolveLogPaths(): { active: string; backup: string } {
  const active = path.join(resolveStateDir(), "oauth-debug.log");
  return { active, backup: path.join(path.dirname(active), "oauth-debug.1.log") };
}

/** The active log, for a reader of recent events (oauth-connect-last-attempt.ts). */
export function oauthDiagnosticLogPath(): string {
  return resolveLogPaths().active;
}

function sanitizeIdentifier(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    return undefined;
  }
  return /^[A-Za-z0-9._:@/-]+$/.test(value) ? value : undefined;
}

function sanitizeTimestamp(value: unknown): string | undefined {
  if ((typeof value !== "string" && typeof value !== "number") || (typeof value === "string" && value.length > 64)) {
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
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function sanitizeStatus(value: unknown): number | string | undefined {
  return sanitizeHttpStatus(value) ?? (typeof value === "string" && STATUS_CODES.has(value) ? value : undefined);
}

function sanitizePositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000_000 ? value : undefined;
}

function sanitizeEpochMilliseconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sanitizeDiagnosticFields(data: OAuthDiagnosticFields): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (typeof data.source === "string" && SOURCES.has(data.source)) {
    fields.source = data.source;
  }

  const profileId = sanitizeIdentifier(data.profileId, 160);
  if (profileId) {
    fields.profileId = profileId;
  }
  const originProfileId = sanitizeIdentifier(data.originProfileId, 160);
  if (originProfileId) {
    fields.originProfileId = originProfileId;
  }
  const provider = sanitizeIdentifier(data.provider, 64);
  if (provider) {
    fields.provider = provider;
  }

  const expiresAt = sanitizeTimestamp(data.expiresAt);
  if (expiresAt) {
    fields.expiresAt = expiresAt;
  }
  if (
    typeof data.expiresInMinutes === "number" &&
    Number.isFinite(data.expiresInMinutes) &&
    Math.abs(data.expiresInMinutes) <= 10_000_000
  ) {
    fields.expiresInMinutes = Math.round(data.expiresInMinutes);
  }

  for (const key of ["refreshFingerprint", "oldRefreshFingerprint", "newRefreshFingerprint"] as const) {
    const fingerprint = sanitizeFingerprint(data[key]);
    if (fingerprint) {
      fields[key] = fingerprint;
    }
  }

  const status = sanitizeStatus(data.status);
  if (status !== undefined) {
    fields.status = status;
  }
  if (typeof data.code === "string" && FAILURE_CODES.has(data.code)) {
    fields.code = data.code;
  }
  if (typeof data.kind === "string" && FAILURE_KINDS.has(data.kind)) {
    fields.kind = data.kind;
  }
  const attemptCount = sanitizePositiveInteger(data.attemptCount);
  if (attemptCount !== undefined) {
    fields.attemptCount = attemptCount;
  }
  const retryAt = sanitizeEpochMilliseconds(data.retryAt);
  if (retryAt !== undefined) {
    fields.retryAt = retryAt;
  }
  const httpStatus = sanitizeHttpStatus(data.httpStatus);
  if (httpStatus !== undefined) {
    fields.httpStatus = httpStatus;
  }
  // The one free-text field, and only through the sanitiser: bounded, control characters and anything that could be a
  // credential removed. Every other string stays an allowlisted code or identifier.
  const providerMessage = sanitizeOAuthErrorDetail(data.providerMessage);
  if (providerMessage !== undefined) {
    fields.providerMessage = providerMessage;
  }
  if (typeof data.stage === "string" && FAILURE_STAGES.has(data.stage)) {
    fields.stage = data.stage;
  }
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

function expireStaleBackup(backup: string, backupStat: fs.Stats | undefined, now: number): boolean {
  if (!backupStat || now - backupStat.mtimeMs <= OAUTH_DIAGNOSTIC_BACKUP_RETENTION_MS) {
    return false;
  }
  try {
    fs.unlinkSync(backup);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return true;
    }
    throw error;
  }
}

/** Copy the trailing whole lines of an oversized file, byte for byte. */
function copyBoundedTail(source: string, sourceSize: number, destination: string): void {
  const buffer = Buffer.allocUnsafe(OAUTH_DIAGNOSTIC_LOG_MAX_BYTES);
  const fd = fs.openSync(source, "r");
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buffer, 0, OAUTH_DIAGNOSTIC_LOG_MAX_BYTES, sourceSize - OAUTH_DIAGNOSTIC_LOG_MAX_BYTES);
  } finally {
    fs.closeSync(fd);
  }
  // The read starts mid-file, so drop the leading partial line.
  const tail = buffer.subarray(0, bytesRead);
  const firstBreak = tail.indexOf(0x0a);
  fs.writeFileSync(destination, firstBreak < 0 ? Buffer.alloc(0) : tail.subarray(firstBreak + 1), {
    flag: "w",
    mode: OAUTH_DIAGNOSTIC_FILE_MODE,
  });
  fs.chmodSync(destination, OAUTH_DIAGNOSTIC_FILE_MODE);
}

/**
 * Rotate the active log into the backup slot, preserving its bytes.
 *
 * An earlier design rewrote the outgoing log through this module's allowlist.
 * That silently destroyed history: the previous writer emitted free-form
 * objects, so every field whose name this allowlist does not know -- including
 * the failure `code` and the refresh fingerprints -- was dropped on the way
 * out. The evidence needed to explain a credential death was gone exactly when
 * someone went looking for it.
 *
 * Rotation is now byte-level only. A file already within the cap is renamed, so
 * nothing is read or rewritten at all; an oversized one (written by a build
 * with no cap) is trimmed to its last whole lines. Either way a retained line
 * keeps every field it was written with. Redaction stays where it belongs, at
 * write time, and the retention window bounds how long pre-allowlist output
 * survives.
 */
function rotateActiveLog(active: string, activeSize: number, backup: string): void {
  if (activeSize > OAUTH_DIAGNOSTIC_LOG_MAX_BYTES) {
    copyBoundedTail(active, activeSize, backup);
    fs.unlinkSync(active);
    return;
  }
  fs.renameSync(active, backup);
  fs.chmodSync(backup, OAUTH_DIAGNOSTIC_FILE_MODE);
}

function appendDiagnosticLine(line: string): void {
  const { active, backup } = resolveLogPaths();
  fs.mkdirSync(path.dirname(active), { recursive: true, mode: 0o700 });
  const activeStat = secureExistingRegularFile(active);
  const backupStat = secureExistingRegularFile(backup);
  // Reaping on write is enough: a backup nothing rotates over is also a backup
  // nothing is appending to, so it cannot grow while it waits to expire.
  expireStaleBackup(backup, backupStat, Date.now());
  const bytes = Buffer.byteLength(line, "utf8");
  if (activeStat && activeStat.size + bytes > OAUTH_DIAGNOSTIC_LOG_MAX_BYTES) {
    rotateActiveLog(active, activeStat.size, backup);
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
export function writeOAuthDiagnosticEvent(event: OAuthDiagnosticEventName, data: OAuthDiagnosticFields): void {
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
