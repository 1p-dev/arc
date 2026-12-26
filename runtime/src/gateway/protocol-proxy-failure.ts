import { AsyncLocalStorage } from "node:async_hooks";
import { REDACT_REGEX_CHUNK_THRESHOLD } from "../logging/redact-bounded.js";
import { redactSensitiveText } from "../logging/redact.js";
import { extractLeadingHttpStatus, parseApiErrorInfo } from "../shared/assistant-error-format.js";

export type CapturedUpstreamFailure = {
  status?: number;
  headers?: Headers;
  retryAfterHeader?: string;
  retryAfterMs?: number;
  destination?: string;
  networkError?: unknown;
};

type CaptureSlot = {
  captured?: CapturedUpstreamFailure;
};

const FETCH_OBSERVER_MARKER = Symbol.for("player-one.protocolProxyFetchObserver");
const STREAM_CAPTURE_KEY = Symbol.for("player-one.protocolProxyFailureCapture");

type FailureObserverState = {
  als: AsyncLocalStorage<CaptureSlot>;
  installedFetch?: typeof globalThis.fetch;
  byStream: WeakMap<object, CaptureSlot>;
};

const observerState: FailureObserverState = (() => {
  const g = globalThis as Record<PropertyKey, unknown>;
  const existing = g[STREAM_CAPTURE_KEY] as FailureObserverState | undefined;
  if (existing) {
    return existing;
  }
  const created: FailureObserverState = {
    als: new AsyncLocalStorage<CaptureSlot>(),
    byStream: new WeakMap<object, CaptureSlot>(),
  };
  g[STREAM_CAPTURE_KEY] = created;
  return created;
})();

function originOfFetchInput(input: Parameters<typeof globalThis.fetch>[0]): string | undefined {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

function sanitizeRetryAfterHeader(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return trimmed;
  }
  return undefined;
}

export function parseRetryAfterHeaderMs(raw: string | null | undefined, now = Date.now()): number | undefined {
  const clean = sanitizeRetryAfterHeader(raw);
  if (!clean) {
    return undefined;
  }
  if (/^\d+$/.test(clean)) {
    const seconds = Number(clean);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : undefined;
  }
  const targetMs = Date.parse(clean);
  if (!Number.isFinite(targetMs)) {
    return undefined;
  }
  return Math.max(0, targetMs - now);
}

function isWrappedFetch(fn: unknown): boolean {
  return typeof fn === "function" && Boolean((fn as unknown as Record<PropertyKey, unknown>)[FETCH_OBSERVER_MARKER]);
}

function ensureFetchObserver(): void {
  const current = globalThis.fetch;
  if (typeof current !== "function") {
    return;
  }
  if (current === observerState.installedFetch || isWrappedFetch(current)) {
    observerState.installedFetch = current;
    return;
  }
  const base = current;
  const wrapped = (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const slot = observerState.als.getStore();
    if (!slot) {
      return base(input, init);
    }
    const destination = originOfFetchInput(input);
    return observerState.als
      .exit(() => base(input, init))
      .then(
        (res) => {
          if (!res.ok) {
            const rawRetryAfter = res.headers.get("retry-after");
            const retryAfterHeader = sanitizeRetryAfterHeader(rawRetryAfter);
            const retryAfterMs = parseRetryAfterHeaderMs(rawRetryAfter);
            slot.captured = {
              status: res.status,
              headers: new Headers(res.headers),
              ...(retryAfterHeader ? { retryAfterHeader } : {}),
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              ...(destination ? { destination } : {}),
            };
          } else {
            slot.captured = undefined;
          }
          return res;
        },
        (error: unknown) => {
          slot.captured = {
            ...(destination ? { destination } : {}),
            networkError: error,
          };
          throw error;
        },
      );
  };
  const assigned = Object.assign(wrapped, base);
  Object.defineProperty(assigned, FETCH_OBSERVER_MARKER, { value: true });
  observerState.installedFetch = assigned;
  globalThis.fetch = assigned;
}

/**
 * Run a protocol-proxy stream creation inside a non-consuming fetch observer so upstream HTTP
 * status, Retry-After header, and destination origin survive even when a provider SDK adapter
 * drops headers on its error event.
 */
export function observeProxyUpstreamFetch<T extends object>(run: () => T): T {
  ensureFetchObserver();
  const slot: CaptureSlot = {};
  const stream = observerState.als.run(slot, run);
  if (stream && typeof stream === "object") {
    observerState.byStream.set(stream, slot);
  }
  return stream;
}

export function readProxyStreamFailure(stream: object | undefined): CapturedUpstreamFailure | undefined {
  if (!stream) {
    return undefined;
  }
  return observerState.byStream.get(stream)?.captured;
}

/** Structured error thrown when a proxied model stream reports an upstream error event. */
export class ProxyUpstreamError extends Error {
  readonly status?: number;
  readonly headers?: Headers;
  readonly retryAfterHeader?: string;
  readonly retryAfterMs?: number;
  readonly destination?: string;
  readonly body?: string;

  constructor(
    message: string,
    params?: {
      status?: number;
      headers?: Headers;
      retryAfterHeader?: string;
      retryAfterMs?: number;
      destination?: string;
      body?: string;
      cause?: unknown;
    },
  ) {
    super(message, params?.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "ProxyUpstreamError";
    this.status = params?.status;
    this.headers = params?.headers;
    this.retryAfterHeader = params?.retryAfterHeader;
    this.retryAfterMs = params?.retryAfterMs;
    this.destination = params?.destination;
    this.body = params?.body;
  }
}

function validHttpStatus(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const num = Number(value.trim());
    if (num >= 100 && num <= 599) {
      return num;
    }
  }
  return undefined;
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractUpstreamStatusFromMessage(message: string | undefined): number | undefined {
  if (!message) {
    return undefined;
  }
  const trimmed = message.trim();
  if (!trimmed) {
    return undefined;
  }
  const leading = extractLeadingHttpStatus(trimmed);
  if (leading) {
    const status = validHttpStatus(leading.code);
    if (status !== undefined && status >= 400) {
      return status;
    }
  }
  const info = parseApiErrorInfo(trimmed);
  const fromInfo = validHttpStatus(info?.httpCode);
  if (fromInfo !== undefined && fromInfo >= 400) {
    return fromInfo;
  }
  const json = parseJsonObject(trimmed);
  if (json) {
    const errObj = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : undefined;
    const fromJson = validHttpStatus(errObj?.code) ?? validHttpStatus(errObj?.status) ?? validHttpStatus(json.status);
    if (fromJson !== undefined && fromJson >= 400) {
      return fromJson;
    }
  }
  return undefined;
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === lower) {
      if (typeof v === "string") {
        return v;
      }
      if (Array.isArray(v) && typeof v[0] === "string") {
        return v[0];
      }
      if (typeof v === "number" && Number.isFinite(v)) {
        return String(v);
      }
    }
  }
  return undefined;
}

const RETRY_AFTER_TEXT_RE = /\bretry[-_\s]?after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)?\b/i;

function extractRetryAfterFromText(raw: string | undefined): { header?: string; ms?: number } {
  if (!raw) {
    return {};
  }
  const json = parseJsonObject(raw);
  if (json) {
    const errObj = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : undefined;
    for (const candidate of [
      errObj?.retry_after,
      errObj?.retryAfter,
      errObj?.reset_seconds,
      errObj?.resets_in_seconds,
      json.retry_after,
      json.retryAfter,
      json.reset_seconds,
      json.resets_in_seconds,
    ]) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
        const secs = Math.ceil(candidate);
        return { header: String(secs), ms: secs * 1_000 };
      }
      if (typeof candidate === "string") {
        const clean = sanitizeRetryAfterHeader(candidate);
        if (clean) {
          return { header: clean, ms: parseRetryAfterHeaderMs(clean) };
        }
      }
    }
  }
  const textMatch = RETRY_AFTER_TEXT_RE.exec(raw);
  if (textMatch) {
    const secs = Number(textMatch[1]);
    if (Number.isFinite(secs) && secs >= 0) {
      const rounded = Math.ceil(secs);
      return { header: String(rounded), ms: rounded * 1_000 };
    }
  }
  return {};
}

export function extractUpstreamStatus(error: unknown, body?: string): number | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const rec = current as Record<string, unknown>;
    const direct = validHttpStatus(rec.status) ?? validHttpStatus(rec.statusCode);
    if (direct !== undefined) {
      return direct;
    }
    if (rec.error && typeof rec.error === "object") {
      const nested = rec.error as Record<string, unknown>;
      const fromNested = validHttpStatus(nested.status) ?? validHttpStatus(nested.statusCode);
      if (fromNested !== undefined) {
        return fromNested;
      }
    }
    if (typeof rec.message === "string") {
      const fromMsg = extractUpstreamStatusFromMessage(rec.message);
      if (fromMsg !== undefined) {
        return fromMsg;
      }
    }
    current = rec.cause;
  }
  if (typeof error === "string") {
    const fromStr = extractUpstreamStatusFromMessage(error);
    if (fromStr !== undefined) {
      return fromStr;
    }
  }
  return extractUpstreamStatusFromMessage(body);
}

export function extractRetryAfterHeader(error: unknown, body?: string): string | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const rec = current as Record<string, unknown>;
    const directHeader = sanitizeRetryAfterHeader(
      typeof rec.retryAfterHeader === "string" ? rec.retryAfterHeader : undefined,
    );
    if (directHeader) {
      return directHeader;
    }
    if (typeof rec.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs > 0) {
      return String(Math.ceil(rec.retryAfterMs / 1_000));
    }
    const fromHeaders = sanitizeRetryAfterHeader(readHeaderValue(rec.headers, "retry-after"));
    if (fromHeaders) {
      return fromHeaders;
    }
    const msHeader = readHeaderValue(rec.headers, "retry-after-ms");
    if (msHeader && /^\d+$/.test(msHeader.trim())) {
      const ms = Number(msHeader.trim());
      if (Number.isFinite(ms) && ms > 0) {
        return String(Math.ceil(ms / 1_000));
      }
    }
    if (typeof rec.body === "string") {
      const fromBody = extractRetryAfterFromText(rec.body);
      if (fromBody.header) {
        return fromBody.header;
      }
    }
    if (typeof rec.message === "string") {
      const fromMsg = extractRetryAfterFromText(rec.message);
      if (fromMsg.header) {
        return fromMsg.header;
      }
    }
    current = rec.cause;
  }
  return extractRetryAfterFromText(body).header;
}

function stripLeadingStatusPrefix(raw: string): string {
  const trimmed = raw.trim();
  const leading = extractLeadingHttpStatus(trimmed);
  if (leading?.rest) {
    return leading.rest;
  }
  return trimmed;
}

export function proxyErrorFromAssistantMessage(
  message: { errorMessage?: string } | undefined,
  captured?: CapturedUpstreamFailure,
): ProxyUpstreamError {
  const rawMessage = message?.errorMessage?.trim() || "provider failed";
  const status = captured?.status ?? extractUpstreamStatusFromMessage(rawMessage);
  const fromText = extractRetryAfterFromText(rawMessage);
  const retryAfterHeader = captured?.retryAfterHeader ?? fromText.header;
  const retryAfterMs = captured?.retryAfterMs ?? fromText.ms;
  const body = stripLeadingStatusPrefix(rawMessage);
  return new ProxyUpstreamError(rawMessage, {
    ...(status !== undefined ? { status } : {}),
    ...(captured?.headers ? { headers: captured.headers } : {}),
    ...(retryAfterHeader ? { retryAfterHeader } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(captured?.destination ? { destination: captured.destination } : {}),
    ...(body ? { body } : {}),
    ...(captured?.networkError !== undefined ? { cause: captured.networkError } : {}),
  });
}

/**
 * Extract only real HTTP response headers attached to an error/cause chain.
 * Never synthesizes a `retry-after` header from message or body text.
 */
export function extractFailureHeaders(error: unknown): Headers {
  const headers = new Headers();
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const rawHeaders = (current as { headers?: unknown }).headers;
    if (rawHeaders instanceof Headers) {
      for (const [k, v] of rawHeaders.entries()) {
        if (!headers.has(k)) {
          headers.set(k, v);
        }
      }
    } else if (rawHeaders && typeof rawHeaders === "object") {
      for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
        if (headers.has(k)) {
          continue;
        }
        if (typeof v === "string") {
          headers.set(k, v);
        } else if (Array.isArray(v) && typeof v[0] === "string") {
          headers.set(k, v[0]);
        } else if (typeof v === "number" && Number.isFinite(v)) {
          headers.set(k, String(v));
        }
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return headers;
}

/**
 * Parse a Retry-After delay strictly from real HTTP response headers (`retry-after` or `retry-after-ms`),
 * never from error message or body text.
 */
export function parseRealRetryAfterMsFromHeaders(headers: Headers, now = Date.now()): number | undefined {
  const rawRetryAfter = headers.get("retry-after");
  const fromSecondsOrDate = parseRetryAfterHeaderMs(rawRetryAfter, now);
  if (fromSecondsOrDate !== undefined) {
    return fromSecondsOrDate;
  }
  const rawMs = headers.get("retry-after-ms")?.trim();
  if (rawMs && /^\d+$/.test(rawMs)) {
    const ms = Number(rawMs);
    if (Number.isFinite(ms) && ms >= 0) {
      return ms;
    }
  }
  return undefined;
}

export function extractFailureBody(error: unknown): string {
  return extractRawBodyText(error) ?? "";
}

const QUOTA_BODY_RE =
  /\b(?:insufficient[_ ]quota|quota(?:[_ ]exceeded)?|usage[_ ]limit(?:[_ ]reached)?|billing|insufficient[_ ]balance|credit(?:s)?[_ ](?:exhausted|depleted|balance)|plan[_ ]limit|spend[_ ]limit|5[- ]?hour|weekly[_ ]limit)\b/i;

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "ERR_SOCKET_CLOSED",
]);

const NETWORK_MESSAGE_RE =
  /\b(?:fetch failed|connection error|socket hang up|network error|failed to fetch|econnreset|econnrefused|etimedout|enotfound|eai_again|connect timeout)\b/i;

const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function extractNetworkErrorCode(error: unknown): string | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const rec = current as Record<string, unknown>;
    if (typeof rec.code === "string") {
      const upper = rec.code.trim().toUpperCase();
      if (NETWORK_ERROR_CODES.has(upper) || upper.startsWith("UND_ERR_")) {
        return upper;
      }
    }
    current = rec.cause;
  }
  return undefined;
}

function isNetworkError(error: unknown, rawBody?: string): boolean {
  if (extractNetworkErrorCode(error) !== undefined) {
    return true;
  }
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const rec = current as Record<string, unknown>;
    if (rec.name === "APIConnectionError" || rec.name === "APIConnectionTimeoutError") {
      return true;
    }
    if (typeof rec.message === "string" && NETWORK_MESSAGE_RE.test(rec.message)) {
      return true;
    }
    current = rec.cause;
  }
  return typeof rawBody === "string" && NETWORK_MESSAGE_RE.test(rawBody);
}

function extractUpstreamErrorCode(rawBody: string | undefined): string | undefined {
  if (!rawBody) {
    return undefined;
  }
  const info = parseApiErrorInfo(rawBody);
  const fromInfo = info?.type?.trim();
  if (fromInfo && SAFE_ERROR_CODE_RE.test(fromInfo)) {
    return fromInfo;
  }
  const json = parseJsonObject(rawBody);
  if (json) {
    const errObj = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : undefined;
    for (const candidate of [errObj?.code, errObj?.type, json.code, json.type]) {
      if (typeof candidate === "string") {
        const trimmed = candidate.trim();
        if (trimmed && trimmed !== "error" && SAFE_ERROR_CODE_RE.test(trimmed)) {
          return trimmed;
        }
      }
    }
  }
  return undefined;
}

function extractRawBodyText(error: unknown, explicitBody?: string): string | undefined {
  if (typeof explicitBody === "string" && explicitBody.trim().length > 0) {
    return explicitBody.trim();
  }
  if (!error || typeof error !== "object") {
    return typeof error === "string" && error.trim().length > 0 ? error.trim() : undefined;
  }
  const rec = error as Record<string, unknown>;
  if (typeof rec.body === "string" && rec.body.trim().length > 0) {
    return rec.body.trim();
  }
  if (rec.error && typeof rec.error === "object") {
    try {
      const serialized = JSON.stringify(rec.error);
      if (serialized && serialized !== "{}") {
        return serialized;
      }
    } catch {
      // fall through to error.message
    }
  }
  if (typeof rec.message === "string" && rec.message.trim().length > 0) {
    const stripped = stripLeadingStatusPrefix(rec.message);
    return stripped || rec.message.trim();
  }
  return undefined;
}

function extractDestination(error: unknown): string | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const rec = current as Record<string, unknown>;
    if (typeof rec.destination === "string" && rec.destination.trim().length > 0) {
      return rec.destination.trim();
    }
    current = rec.cause;
  }
  return undefined;
}

function redactProxyFailureText(raw: string, secrets?: readonly (string | undefined)[]): string {
  let text = raw.slice(0, REDACT_REGEX_CHUNK_THRESHOLD);
  if (secrets) {
    for (const secret of secrets) {
      const trimmed = secret?.trim();
      if (trimmed && trimmed.length >= 4) {
        text = text.split(trimmed).join("[redacted]");
      }
    }
  }
  text = redactSensitiveText(text, { mode: "tools" });
  return text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/giu, "Bearer [redacted]");
}

function redactProxyFailureCode(
  rawCode: string | undefined,
  secrets?: readonly (string | undefined)[],
): string | undefined {
  if (!rawCode) {
    return undefined;
  }
  const redacted = redactProxyFailureText(rawCode, secrets).trim();
  if (!redacted || redacted !== rawCode) {
    return "[redacted]";
  }
  return redacted;
}

/** A run of key-like characters this long in a reason is taken for a credential, whatever its prefix. */
const KEY_LIKE_RUN_RE = /[A-Za-z0-9_-]{32,}/u;

function safeReasonPart(part: string, secrets?: readonly (string | undefined)[]): string {
  const trimmed = part.trim();
  if (
    !trimmed ||
    !SAFE_ERROR_CODE_RE.test(trimmed) ||
    KEY_LIKE_RUN_RE.test(trimmed) ||
    redactProxyFailureText(trimmed, secrets) !== trimmed
  ) {
    return "[redacted]";
  }
  return trimmed;
}

/**
 * A classified reason with nothing free in it. It can carry an error's own name and code (`Name:code`), which an
 * upstream or a library sets to anything, so each part is kept only as a short plain token with no secret in it, and
 * is otherwise `[redacted]`.
 */
function safeProxyFailureReason(reason: string, secrets?: readonly (string | undefined)[]): string {
  const [head = "", ...rest] = reason.split(":");
  const parts = [safeReasonPart(head, secrets)];
  if (rest.length > 0) {
    parts.push(safeReasonPart(rest.join(":"), secrets));
  }
  return parts.join(":");
}

/** What a failed call may say of itself in the log and in usage.db: never the error's text. */
export type ProxyFailureLogDetails = {
  upstreamStatus?: number;
  reason: string;
  code?: string;
  destination: string;
  /** Arc's own code for a refusal it recognizes, beside what the provider said. */
  refusal?: string;
};

/**
 * Work out a failed call's status, reason, error code and destination. The error's text is read here and goes no
 * further: an upstream can quote the message a person sent in it.
 */
export function classifyProxyFailure(params: {
  status?: number;
  destination?: string;
  error?: unknown;
  body?: string;
  refusedLocally: boolean;
  secrets?: readonly (string | undefined)[];
}): ProxyFailureLogDetails {
  const rawBody = extractRawBodyText(params.error, params.body);
  const upstreamStatus = params.status ?? extractUpstreamStatus(params.error, rawBody);
  const rawCode = params.refusedLocally ? undefined : extractUpstreamErrorCode(rawBody);
  const code = redactProxyFailureCode(rawCode, params.secrets);
  const destination =
    params.destination ?? (params.refusedLocally ? "refused locally" : (extractDestination(params.error) ?? "-"));

  let reason: string;
  if (upstreamStatus !== undefined) {
    const quotaSignal = QUOTA_BODY_RE.test(`${rawCode ?? ""} ${rawBody ?? ""}`);
    if (upstreamStatus === 429) {
      reason = quotaSignal ? "quota" : "rate_limit";
    } else if (upstreamStatus === 402) {
      reason = "quota";
    } else if (upstreamStatus === 401 || upstreamStatus === 403) {
      reason = upstreamStatus === 403 && quotaSignal ? "quota" : "auth";
    } else if (upstreamStatus === 400 || upstreamStatus === 422) {
      reason = "bad_request";
    } else if (upstreamStatus === 404) {
      reason = "not_found";
    } else if (upstreamStatus === 408) {
      reason = "timeout";
    } else if (upstreamStatus >= 500 && upstreamStatus <= 599) {
      reason = "upstream_5xx";
    } else if (upstreamStatus >= 400 && upstreamStatus <= 499) {
      reason = "upstream_4xx";
    } else {
      reason = `upstream_${upstreamStatus}`;
    }
  } else if (params.refusedLocally) {
    const err = params.error as { code?: unknown; reason?: unknown; name?: unknown } | undefined;
    const errCode = typeof err?.code === "string" ? err.code : typeof err?.reason === "string" ? err.reason : "";
    const name = typeof err?.name === "string" ? err.name : "Error";
    reason = errCode ? `${name}:${errCode}` : name;
  } else if (isNetworkError(params.error, rawBody)) {
    const netCode = extractNetworkErrorCode(params.error);
    reason = netCode ? `network_error:${netCode}` : "network_error";
  } else {
    const err = params.error as { code?: unknown; reason?: unknown; name?: unknown } | undefined;
    if (!err || typeof err !== "object") {
      reason = "unknown";
    } else {
      const errCode = typeof err.code === "string" ? err.code : typeof err.reason === "string" ? err.reason : "";
      const name = typeof err.name === "string" ? err.name : "Error";
      reason = errCode ? `${name}:${errCode}` : name;
    }
  }

  return {
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
    reason: safeProxyFailureReason(reason, params.secrets),
    ...(code ? { code } : {}),
    destination,
  };
}

/**
 * The short reason a log line gives for an error that stopped a call (`network_error:ECONNRESET`, `TypeError`). Never
 * its message, which can hold what a person sent or an upstream answered.
 */
export function proxyErrorReason(error: unknown, secrets?: readonly (string | undefined)[]): string {
  return classifyProxyFailure({ error, refusedLocally: false, ...(secrets ? { secrets } : {}) }).reason;
}

/**
 * The failure's reason for usage.db's `error_reason`: the classified reason and, when the upstream named one, its error
 * code (`rate_limit:rate_limit_error`), held to the same check as the reason (`safeReasonPart`). Never the body: no
 * key, token or email reaches the row.
 */
export function proxyFailureUsageReason(
  details: Pick<ProxyFailureLogDetails, "reason" | "code">,
  secrets?: readonly (string | undefined)[],
): string {
  return details.code ? `${details.reason}:${safeReasonPart(details.code, secrets)}` : details.reason;
}
