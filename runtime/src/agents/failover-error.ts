import { isLocalConfigError, readErrorName } from "../infra/errors.js";
import { isGatewayDrainingError } from "../process/command-queue.js";
import {
  classifyFailoverReason,
  classifyFailoverReasonFromHttpStatus,
  isTimeoutErrorMessage,
  type FailoverReason,
} from "./pi-embedded-helpers.js";

const ABORT_TIMEOUT_RE = /request was aborted|request aborted/i;

/**
 * `code` stamped on the FailoverError thrown at MODEL RESOLUTION (the model id
 * is unknown to the dispatch registry, before any session activity). Providers
 * can also surface `model_not_found` from the live call (e.g. a 403 region
 * gate), so the code keeps diagnostics precise. Turn persistence is tracked at
 * the SessionManager write boundary, never inferred from this code.
 */
export const MODEL_RESOLUTION_ERROR_CODE = "model_resolution";

export class FailoverError extends Error {
  readonly reason: FailoverReason;
  readonly provider?: string;
  readonly model?: string;
  readonly profileId?: string;
  readonly status?: number;
  readonly code?: string;
  /**
   * How long until the condition that caused this failure is expected to clear,
   * when that is knowable (e.g. the soonest account cooldown expiry behind a
   * quota ceiling). Transports turn it into a `Retry-After` so a client waits
   * for real capacity instead of hot-looping against a closed door.
   */
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    params: {
      reason: FailoverReason;
      provider?: string;
      model?: string;
      profileId?: string;
      status?: number;
      code?: string;
      retryAfterMs?: number;
      cause?: unknown;
    },
  ) {
    super(message, { cause: params.cause });
    this.name = "FailoverError";
    this.reason = params.reason;
    this.provider = params.provider;
    this.model = params.model;
    this.profileId = params.profileId;
    this.status = params.status;
    this.code = params.code;
    this.retryAfterMs = params.retryAfterMs;
  }
}

export function isFailoverError(err: unknown): err is FailoverError {
  return err instanceof FailoverError;
}

export function resolveFailoverStatus(reason: FailoverReason): number | undefined {
  switch (reason) {
    case "billing":
      return 402;
    case "rate_limit":
      return 429;
    case "overloaded":
      return 503;
    case "auth":
      return 401;
    case "auth_permanent":
    case "suspended":
      return 403;
    case "timeout":
      return 408;
    case "format":
      return 400;
    case "model_not_found":
      return 404;
    case "session_expired":
      return 410; // Gone - session no longer exists
    case "gateway_restarting":
      // Service Unavailable: the instance is coming back, so a caller should
      // retry rather than treat this as a fault of its own request (#509).
      return 503;
    case "invalid_config":
      // The request was fine and no upstream was asked: this instance is
      // misconfigured. 500, and deliberately NOT 503 -- there is nothing to
      // retry until a person changes the config, and a client that backs off
      // and retries would hammer a door that cannot open (#715).
      return 500;
    case "own_fault":
      return 500;
    default:
      return undefined;
  }
}

function findErrorProperty<T>(
  err: unknown,
  reader: (candidate: unknown) => T | undefined,
  seen: Set<object> = new Set(),
): T | undefined {
  const direct = reader(err);
  if (direct !== undefined) {
    return direct;
  }
  if (!err || typeof err !== "object") {
    return undefined;
  }
  if (seen.has(err)) {
    return undefined;
  }
  seen.add(err);
  const candidate = err as { error?: unknown; cause?: unknown };
  return findErrorProperty(candidate.error, reader, seen) ?? findErrorProperty(candidate.cause, reader, seen);
}

function readDirectStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const candidate =
    (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
  if (typeof candidate === "number") {
    return candidate;
  }
  if (typeof candidate === "string" && /^\d+$/.test(candidate)) {
    return Number(candidate);
  }
  return undefined;
}

function getStatusCode(err: unknown): number | undefined {
  return findErrorProperty(err, readDirectStatusCode);
}

function readDirectErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const directCode = (err as { code?: unknown }).code;
  if (typeof directCode === "string") {
    const trimmed = directCode.trim();
    return trimmed ? trimmed : undefined;
  }
  const status = (err as { status?: unknown }).status;
  if (typeof status !== "string" || /^\d+$/.test(status)) {
    return undefined;
  }
  const trimmed = status.trim();
  return trimmed ? trimmed : undefined;
}

function getErrorCode(err: unknown): string | undefined {
  return findErrorProperty(err, readDirectErrorCode);
}

function readDirectErrorMessage(err: unknown): string | undefined {
  if (err instanceof Error) {
    return err.message || undefined;
  }
  if (typeof err === "string") {
    return err || undefined;
  }
  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return String(err);
  }
  if (typeof err === "symbol") {
    return err.description ?? undefined;
  }
  if (err && typeof err === "object") {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && message) {
      return message;
    }
    const errorMessage = (err as { errorMessage?: unknown }).errorMessage;
    if (typeof errorMessage === "string" && errorMessage) {
      return errorMessage;
    }
  }
  return undefined;
}

function readDirectRetryAfterMs(err: unknown): number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const value = (err as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function getRetryAfterMs(err: unknown): number | undefined {
  return findErrorProperty(err, readDirectRetryAfterMs);
}

function getErrorMessage(err: unknown): string {
  return findErrorProperty(err, readDirectErrorMessage) ?? "";
}

function getErrorCause(err: unknown): unknown {
  if (!err || typeof err !== "object" || !("cause" in err)) {
    return undefined;
  }
  return (err as { cause?: unknown }).cause;
}

/** Classify rate-limit / overloaded from symbolic error codes like RESOURCE_EXHAUSTED. */
function classifyFailoverReasonFromSymbolicCode(raw: string | undefined): FailoverReason | null {
  const normalized = raw?.trim().toUpperCase();
  if (!normalized) {
    return null;
  }
  switch (normalized) {
    case "RESOURCE_EXHAUSTED":
    case "RATE_LIMIT":
    case "RATE_LIMITED":
    case "RATE_LIMIT_EXCEEDED":
    case "TOO_MANY_REQUESTS":
    case "THROTTLED":
    case "THROTTLING":
    case "THROTTLINGEXCEPTION":
    case "THROTTLING_EXCEPTION":
      return "rate_limit";
    case "OVERLOADED":
    case "OVERLOADED_ERROR":
      return "overloaded";
    default:
      return null;
  }
}

function hasTimeoutHint(err: unknown): boolean {
  if (!err) {
    return false;
  }
  if (readErrorName(err) === "TimeoutError") {
    return true;
  }
  const message = getErrorMessage(err);
  return Boolean(message && isTimeoutErrorMessage(message));
}

export function isTimeoutError(err: unknown): boolean {
  if (hasTimeoutHint(err)) {
    return true;
  }
  if (!err || typeof err !== "object") {
    return false;
  }
  if (readErrorName(err) !== "AbortError") {
    return false;
  }
  const message = getErrorMessage(err);
  if (message && ABORT_TIMEOUT_RE.test(message)) {
    return true;
  }
  const cause = "cause" in err ? (err as { cause?: unknown }).cause : undefined;
  const reason = "reason" in err ? (err as { reason?: unknown }).reason : undefined;
  return hasTimeoutHint(cause) || hasTimeoutHint(reason);
}

export function resolveFailoverReasonFromError(err: unknown): FailoverReason | null {
  if (isFailoverError(err)) {
    return err.reason;
  }

  // Before every provider heuristic below, because this error is not the
  // provider's and the heuristics can only mislabel it. It says so itself --
  // the `INVALID_CONFIG` code its thrower stamped on -- so this is a positive
  // assertion, not a fall-through for anything we cannot read. An unreadable
  // PROVIDER error still lands on `unknown` at the bottom of this function and
  // still walks the chain (#715).
  if (isLocalConfigError(err)) {
    return "invalid_config";
  }

  const status = getStatusCode(err);
  const message = getErrorMessage(err);
  const statusReason = classifyFailoverReasonFromHttpStatus(status, message);
  if (statusReason) {
    return statusReason;
  }

  // Check symbolic error codes (e.g. RESOURCE_EXHAUSTED from Google APIs)
  const symbolicCodeReason = classifyFailoverReasonFromSymbolicCode(getErrorCode(err));
  if (symbolicCodeReason) {
    return symbolicCodeReason;
  }

  const code = (getErrorCode(err) ?? "").toUpperCase();
  if (
    [
      "ETIMEDOUT",
      "ESOCKETTIMEDOUT",
      "ECONNRESET",
      "ECONNABORTED",
      "ECONNREFUSED",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "EHOSTDOWN",
      "ENETRESET",
      "EPIPE",
      "EAI_AGAIN",
    ].includes(code)
  ) {
    return "timeout";
  }
  // Walk into error cause chain *before* timeout heuristics so that a specific
  // cause (e.g. RESOURCE_EXHAUSTED wrapped in AbortError) overrides a parent
  // message-based "timeout" guess from isTimeoutError.
  const cause = getErrorCause(err);
  if (cause && cause !== err) {
    const causeReason = resolveFailoverReasonFromError(cause);
    if (causeReason) {
      return causeReason;
    }
  }
  if (isTimeoutError(err)) {
    return "timeout";
  }
  if (!message) {
    return null;
  }
  return classifyFailoverReason(message);
}

export function describeFailoverError(err: unknown): {
  message: string;
  reason?: FailoverReason;
  status?: number;
  code?: string;
  retryAfterMs?: number;
} {
  if (isFailoverError(err)) {
    return {
      message: err.message,
      reason: err.reason,
      status: err.status,
      code: err.code,
      retryAfterMs: err.retryAfterMs,
    };
  }
  // A draining runtime is not a FailoverError and its message classifies as
  // nothing, so it used to arrive at the HTTP layer with no reason and no
  // status and be rendered "internal error: ..." at 500 -- a fault the caller
  // would page on rather than a restart it should retry (#509). The reason
  // vocabulary already exists (#542); this is the same fact reaching one more
  // reader.
  if (isGatewayDrainingError(err)) {
    return {
      message: getErrorMessage(err) || String(err),
      reason: "gateway_restarting",
      status: resolveFailoverStatus("gateway_restarting"),
    };
  }
  const message = getErrorMessage(err) || String(err);
  const retryAfterMs = getRetryAfterMs(err);
  return {
    message,
    reason: resolveFailoverReasonFromError(err) ?? undefined,
    status: getStatusCode(err),
    code: getErrorCode(err),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/** A provider's machine code: lowercase words joined by underscores, as Anthropic writes them. */
const PROVIDER_REFUSAL_CODE = /^[a-z][a-z0-9_]{2,79}$/;

function readDirectRefusalCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const code = (err as { details?: { error_code?: unknown } }).details?.error_code;
  return typeof code === "string" && PROVIDER_REFUSAL_CODE.test(code) ? code : undefined;
}

/**
 * The provider's own machine code for a refusal, when its error body names
 * one: Anthropic's `{ error: { details: { error_code } } }`, read from the
 * error object or from the raw body its message carries (the embedded runner
 * passes "403 {...}" on as text). A code, never the provider's prose, so a
 * caller decides on it in any language.
 */
export function providerRefusalCode(err: unknown): string | undefined {
  const direct = findErrorProperty(err, readDirectRefusalCode);
  if (direct) {
    return direct;
  }
  const match = /"error_code"\s*:\s*"([^"]{1,80})"/.exec(getErrorMessage(err));
  return match && PROVIDER_REFUSAL_CODE.test(match[1]) ? match[1] : undefined;
}

export function coerceToFailoverError(
  err: unknown,
  context?: {
    provider?: string;
    model?: string;
    profileId?: string;
  },
): FailoverError | null {
  if (isFailoverError(err)) {
    return err;
  }
  const reason = resolveFailoverReasonFromError(err);
  if (!reason) {
    return null;
  }

  const message = getErrorMessage(err) || String(err);
  const status = getStatusCode(err) ?? resolveFailoverStatus(reason);
  const code = getErrorCode(err);

  return new FailoverError(message, {
    reason,
    provider: context?.provider,
    model: context?.model,
    profileId: context?.profileId,
    status,
    code,
    cause: err instanceof Error ? err : undefined,
  });
}
