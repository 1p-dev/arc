import { parseCliProxyTraceId } from "player-one/plugin-sdk/router-provider";
import { isRouterUpstreamOverload, parseVendorSuspension } from "player-one/plugin-sdk/virtual-account-adapter";
import type {
  AdapterConnectionContext,
  AdapterConnectionHealth,
  ClassifiedProviderError,
  ProviderWireError,
  ResponseHeaderInput,
  VirtualAccountFailureTrace,
  VirtualAccountVia,
} from "player-one/plugin-sdk/virtual-account-adapter";

/** Connection-level backoff after transport/network failure or router client-key 401 (D-1203). */
export const CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS = 20_000;
/** Default cooldown duration when a 503/429 provides no Retry-After header or reset hint. */
const DEFAULT_COOLDOWN_FALLBACK_MS = 60_000;
/** Upper bound on parsed Retry-After / quota-reset windows (32 days, supporting weekly/monthly resets). */
const MAX_RETRY_AFTER_SECONDS = 32 * 24 * 60 * 60;
const MAX_TRACKED_CONNECTIONS = 128;
const MAX_UPSTREAM_ERROR_CHARS = 240;

type ConnectionHold = {
  reason: "connection_unreachable";
  until: number;
  detail?: string;
  /** The router refused Arc's own key (`AdapterConnectionHealth.clientKeyRejected`). */
  clientKeyRejected?: { status?: number };
};

const connectionHolds = new Map<string, ConnectionHold>();
/**
 * The router refused the connection's management key: until when management reads stay unsent (T-1209). Kept apart
 * from `connectionHolds` on purpose: chat and Test go out with the client key, which the refusal says nothing about
 * (router-accounts plan 01, "management reads only"), so this hold is shown, never routed on.
 */
const managementHolds = new Map<string, number>();

function connectionKey(connectionProfileId: string): string {
  return connectionProfileId.trim().toLowerCase();
}

function storeConnectionHold(connectionProfileId: string, hold: ConnectionHold, now: number): number {
  const key = connectionKey(connectionProfileId);
  if (!key) {
    return hold.until;
  }
  if (connectionHolds.size >= MAX_TRACKED_CONNECTIONS && !connectionHolds.has(key)) {
    for (const [existingKey, existingHold] of connectionHolds) {
      if (existingHold.until <= now) {
        connectionHolds.delete(existingKey);
      }
    }
  }
  const existing = connectionHolds.get(key);
  if (existing && existing.until > hold.until && existing.reason === hold.reason) {
    return existing.until;
  }
  connectionHolds.set(key, hold);
  return hold.until;
}

/** Record a 20-second unreachable hold on a router connection so sibling accounts fail fast without cooling. */
export function recordCliProxyConnectionUnreachable(
  connectionProfileId: string,
  now: number,
  detail?: string,
  clientKeyRejected?: { status?: number },
): number {
  const until = now + CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS;
  return storeConnectionHold(
    connectionProfileId,
    {
      reason: "connection_unreachable",
      until,
      ...(detail ? { detail } : {}),
      ...(clientKeyRejected ? { clientKeyRejected } : {}),
    },
    now,
  );
}

/**
 * Mirror the management key's hold onto its connection after a management call: held while the key is held, and
 * cleared as soon as the connection's current key is not (a relinked key that reads, or a hold that ran out), so a
 * stale refusal never outlives the key it was about.
 */
export function recordCliProxyManagementHold(
  connectionProfileId: string,
  until: number | undefined,
  now: number = Date.now(),
): void {
  const key = connectionKey(connectionProfileId);
  if (!key) {
    return;
  }
  if (typeof until !== "number" || !Number.isFinite(until) || until <= now) {
    managementHolds.delete(key);
    return;
  }
  if (managementHolds.size >= MAX_TRACKED_CONNECTIONS && !managementHolds.has(key)) {
    for (const [existingKey, existingUntil] of managementHolds) {
      if (existingUntil <= now) {
        managementHolds.delete(existingKey);
      }
    }
  }
  managementHolds.set(key, until);
}

/** Until when the router's management key is held for this connection (epoch ms), for display only. */
export function getCliProxyManagementHold(
  connectionProfileId: string,
  now: number = Date.now(),
): { until: number } | undefined {
  const key = connectionKey(connectionProfileId);
  const until = key ? managementHolds.get(key) : undefined;
  if (until === undefined) {
    return undefined;
  }
  if (until <= now) {
    managementHolds.delete(key);
    return undefined;
  }
  return { until };
}

/**
 * Report connection-level health for a CLIProxyAPI connection profile, pruning expired holds on read. Only the
 * router being unreachable or refusing the client key counts: a management hold never blocks model traffic.
 */
export function getCliProxyConnectionHealth(
  connectionProfileId: string,
  now: number = Date.now(),
): AdapterConnectionHealth {
  const key = connectionKey(connectionProfileId);
  if (!key) {
    return { healthy: true };
  }
  const hold = connectionHolds.get(key);
  if (!hold) {
    return { healthy: true };
  }
  if (hold.until <= now) {
    connectionHolds.delete(key);
    return { healthy: true };
  }
  return {
    healthy: false,
    reason: hold.reason,
    until: hold.until,
    ...(hold.detail ? { detail: hold.detail } : {}),
    ...(hold.clientKeyRejected ? { clientKeyRejected: hold.clientKeyRejected } : {}),
  };
}

/** Clear one connection's holds, health and management (on disconnect), or all of them (in tests). */
export function clearCliProxyConnectionHealth(connectionProfileId?: string): void {
  if (!connectionProfileId) {
    connectionHolds.clear();
    managementHolds.clear();
    return;
  }
  connectionHolds.delete(connectionKey(connectionProfileId));
  managementHolds.delete(connectionKey(connectionProfileId));
}

/** Read one header value case-insensitively from either a `Headers` instance or a plain record. */
export function readHeaderCaseInsensitive(headers: ResponseHeaderInput | undefined, name: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    const val = headers.get(target);
    return val?.trim() || undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw === "string" && raw.trim()) {
      return raw.trim();
    }
  }
  return undefined;
}

/** Strip keys, org/project ids, and emails from upstream error text before keeping it in logs or metadata. */
export function sanitizeCliProxyErrorText(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw
    .replace(/(?<![A-Za-z0-9])(?:sk-|sk_|pk_|rk_|ghp_|AIza)[A-Za-z0-9_\-*.]{4,}/gu, "[redacted-key]")
    .replace(/(?<![A-Za-z0-9])org-[A-Za-z0-9]+/gu, "org-[redacted]")
    .replace(/(?<![A-Za-z0-9])proj_[A-Za-z0-9]+/gu, "proj_[redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[redacted-email]")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > MAX_UPSTREAM_ERROR_CHARS ? cleaned.slice(0, MAX_UPSTREAM_ERROR_CHARS) : cleaned;
}

function clampPositiveSeconds(raw: number): number | undefined {
  if (!Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  const secs = Math.ceil(raw);
  return secs <= MAX_RETRY_AFTER_SECONDS ? secs : undefined;
}

function parseDurationTextToSeconds(raw: string): number | undefined {
  const unitSeconds: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1 };
  let total = 0;
  let matched = false;
  for (const part of raw.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])(?![a-z])/giu)) {
    const amount = Number(part[1]);
    const unit = (part[2] ?? "").toLowerCase();
    const mult = unitSeconds[unit];
    if (Number.isFinite(amount) && mult) {
      total += amount * mult;
      matched = true;
    }
  }
  return matched ? clampPositiveSeconds(total) : undefined;
}

function parseTimestampOrDurationValue(value: unknown, now: number, unit: "sec" | "ms" = "sec"): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      return undefined;
    }
    if (value > 1_000_000_000_000) {
      return clampPositiveSeconds((value - now) / 1000);
    }
    if (value > 1_000_000_000) {
      return clampPositiveSeconds(value - now / 1000);
    }
    return clampPositiveSeconds(unit === "ms" ? value / 1000 : value);
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    return parseTimestampOrDurationValue(Number(trimmed), now, unit);
  }
  const duration = parseDurationTextToSeconds(trimmed);
  if (duration !== undefined) {
    return duration;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate) && parsedDate > now) {
    return clampPositiveSeconds((parsedDate - now) / 1000);
  }
  return undefined;
}

function parseRetryAfterFromJsonObject(obj: unknown, now: number, depth = 0): number | undefined {
  if (!obj || typeof obj !== "object" || depth > 4) {
    return undefined;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = parseRetryAfterFromJsonObject(item, now, depth + 1);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  const rec = obj as Record<string, unknown>;
  for (const key of ["retry_after_ms", "retryAfterMs"]) {
    const secs = parseTimestampOrDurationValue(rec[key], now, "ms");
    if (secs !== undefined) {
      return secs;
    }
  }
  for (const key of [
    "resets_in_seconds",
    "resetsInSeconds",
    "reset_seconds",
    "resetSeconds",
    "resets_at",
    "resetsAt",
    "reset_time",
    "resetTime",
    "reset_at",
    "resetAt",
    "retry_after",
    "retryAfter",
    "cooldown_seconds",
    "cooldownSeconds",
    "retryDelay",
    "quotaResetDelay",
    "quotaResetTimeStamp",
    "retry_at",
    "retryAt",
  ]) {
    const secs = parseTimestampOrDurationValue(rec[key], now, "sec");
    if (secs !== undefined) {
      return secs;
    }
  }
  for (const nestedKey of ["error", "details", "metadata"]) {
    if (rec[nestedKey] !== undefined) {
      const found = parseRetryAfterFromJsonObject(rec[nestedKey], now, depth + 1);
      if (found !== undefined) {
        return found;
      }
    }
  }
  if (typeof rec.last_upstream_error === "string" && rec.last_upstream_error.trim()) {
    const nested = tryParseEmbeddedJson(rec.last_upstream_error);
    if (nested !== undefined) {
      const found = parseRetryAfterFromJsonObject(nested, now, depth + 1);
      if (found !== undefined) {
        return found;
      }
    }
    const fromUpstreamText = parseRetryAfterFromText(rec.last_upstream_error, now);
    if (fromUpstreamText !== undefined) {
      return fromUpstreamText;
    }
  }
  return undefined;
}

function parseRetryAfterFromText(message: string, now: number): number | undefined {
  const jsonFieldSec =
    /"(?:resets?_in_seconds|reset_seconds|cooldown_seconds|retry_after)"\s*:\s*(\d+(?:\.\d+)?)/iu.exec(message);
  if (jsonFieldSec?.[1]) {
    const parsed = parseTimestampOrDurationValue(Number(jsonFieldSec[1]), now, "sec");
    if (parsed !== undefined) {
      return parsed;
    }
  }
  const jsonFieldAt = /"(?:resets?_at|reset_time)"\s*:\s*(?:"([^"]+)"|(\d+(?:\.\d+)?))/iu.exec(message);
  if (jsonFieldAt) {
    const rawVal = jsonFieldAt[1] ?? (jsonFieldAt[2] ? Number(jsonFieldAt[2]) : undefined);
    const parsed = parseTimestampOrDurationValue(rawVal, now, "sec");
    if (parsed !== undefined) {
      return parsed;
    }
  }
  const durationMatch =
    /(?:retry\s+after|try\s+again\s+in|resets?\s+(?:in|after)|cooldown(?:\s+(?:for|of|in))?)\s+((?:\s*\d+(?:\.\d+)?\s*[dhms])+)/iu.exec(
      message,
    );
  if (durationMatch?.[1]) {
    const fromDuration = parseDurationTextToSeconds(durationMatch[1]);
    if (fromDuration !== undefined) {
      return fromDuration;
    }
  }
  const plainSecMatch = /retry[_-]?after[:=\s]+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)?/iu.exec(message);
  if (plainSecMatch?.[1]) {
    const fromPlain = clampPositiveSeconds(Number(plainSecMatch[1]));
    if (fromPlain !== undefined) {
      return fromPlain;
    }
  }
  const isoMatch =
    /(?:quota\s+resets?\s+at|resets?\s+(?:at|on)|until)\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2}))/iu.exec(
      message,
    );
  if (isoMatch?.[1]) {
    const parsedDate = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsedDate) && parsedDate > now) {
      const fromIso = clampPositiveSeconds((parsedDate - now) / 1000);
      if (fromIso !== undefined) {
        return fromIso;
      }
    }
  }
  return undefined;
}

function tryParseEmbeddedJson(message: string): unknown {
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return undefined;
  }
  try {
    return JSON.parse(message.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/** Parse Retry-After header (delta-seconds or HTTP-date) or reset text/JSON from error body into positive seconds. */
export function parseRetryAfterSeconds(
  headers: ResponseHeaderInput | undefined,
  message: string | undefined,
  now: number,
): number | undefined {
  const headerVal = readHeaderCaseInsensitive(headers, "retry-after");
  if (headerVal) {
    const fromHeader = parseTimestampOrDurationValue(headerVal, now, "sec");
    if (fromHeader !== undefined) {
      return fromHeader;
    }
  }
  if (typeof message === "string" && message.trim()) {
    const parsedJson = tryParseEmbeddedJson(message);
    if (parsedJson !== undefined) {
      const fromJson = parseRetryAfterFromJsonObject(parsedJson, now);
      if (fromJson !== undefined) {
        return fromJson;
      }
    }
    const fromText = parseRetryAfterFromText(message, now);
    if (fromText !== undefined) {
      return fromText;
    }
  }
  return undefined;
}

const COOLDOWN_503_CODES = new Set(["auth_unavailable", "auth_not_found", "model_cooldown"]);
const COOLDOWN_503_RE = /\b(auth_unavailable|auth_not_found|model_cooldown)\b/iu;
const USAGE_LIMIT_REACHED_RE = /\b(?:usage_limit_reached|usage\s+limit\s+has\s+been\s+reached)\b/iu;
const RATE_LIMIT_TEXT_RE =
  /\b(individual\s+quota\s+reached|usage_limit_reached|usage\s+limit\s+has\s+been\s+reached|quota\s+(?:reached|exceeded|exhausted)|(?:model_)?quota_exhausted|resource_exhausted|rate[_ -]?limit(?:ed|_exceeded)?|too\s+many\s+requests)\b/iu;
const COOLING_DOWN_MODEL_RE = /\ball\s+credentials\s+for\s+model\b[^\n]{0,160}\bcooling\s+down\b/iu;
const UPSTREAM_AUTH_RE =
  /\b(oauth|token\s+expired|invalid_grant|re-?authenticate|sign[\s-]?in|session\s+expired|upstream\s+401|upstream\s+403)\b/iu;
const ROUTER_CLIENT_KEY_RE =
  /\b(invalid\s+api\s+key|missing\s+api\s+key|invalid\s+client\s+key|unauthorized\s+client|invalid_credential|no_credentials)\b/iu;
const LOCAL_CONNECTION_HOLD_REFUSAL_RE =
  /\bconnection_unhealthy\b|router\s+connection\s+\S+\s+is\s+temporarily\s+unavailable\s*\((?:connection_unreachable|management_held)\)/iu;
const EXPLICIT_NETWORK_ERROR_RE =
  /\b(?:econnrefused|econnreset|etimedout|esockettimedout|enotfound|ehostunreach|ehostdown|enetunreach|econnaborted|epipe|eai_again|fetch\s+failed|socket\s+hang\s+up|connection\s+refused|connection\s+reset|network\s+error|network\s+request\s+failed|err_connection_refused)\b/iu;

function extractEmbeddedHttpStatus(message: string | undefined): number | undefined {
  if (typeof message !== "string") {
    return undefined;
  }
  const trimmed = message.trim();
  if (!trimmed) {
    return undefined;
  }
  const leading =
    /^(?:http(?:\/[\d.]+)?\s+)?(\d{3})(?:\s*[:\-–]|\s+(?=\S))/iu.exec(trimmed) ??
    /^\((\d{3})\)\s*:?/u.exec(trimmed) ??
    /^[a-z][\w\s.-]*?\berror\s*\((\d{3})\)\s*:?/iu.exec(trimmed);
  if (leading?.[1]) {
    const code = Number(leading[1]);
    if (code >= 400 && code <= 599) {
      return code;
    }
  }
  return undefined;
}

function matchCooldown503Reason(code: string | undefined, message: string | undefined): string | undefined {
  const normalizedCode = code?.trim().toLowerCase();
  if (normalizedCode && COOLDOWN_503_CODES.has(normalizedCode)) {
    return normalizedCode;
  }
  const msgMatch = message ? COOLDOWN_503_RE.exec(message) : null;
  if (msgMatch?.[1]) {
    return msgMatch[1].toLowerCase();
  }
  if (message && COOLING_DOWN_MODEL_RE.test(message)) {
    return "model_cooldown";
  }
  if (message && /\bno\s+auth\s+available\b/iu.test(message)) {
    return "auth_unavailable";
  }
  return undefined;
}

function matchRateLimitOrQuotaReason(code: string | undefined, message: string | undefined): string | undefined {
  const cooldownCode = matchCooldown503Reason(code, message);
  if (cooldownCode) {
    return cooldownCode;
  }
  const combined = `${code ?? ""} ${message ?? ""}`.trim();
  if (combined && USAGE_LIMIT_REACHED_RE.test(combined)) {
    return "usage_limit_reached";
  }
  if (combined && RATE_LIMIT_TEXT_RE.test(combined)) {
    return "rate_limit";
  }
  return undefined;
}

/**
 * Classify a CLIProxyAPI wire error into the adapter contract:
 * - Local connection-hold refusal (`connection_unhealthy`) -> NEVER re-arms or extends the hold
 * - `auth_unavailable` quoting a provider overload or 5xx -> retryable `upstream_error`, never a cooldown
 * - HTTP 503 `auth_unavailable`/`auth_not_found`/`model_cooldown` (even quoting upstream 404), HTTP 429,
 *   or matching text codes (even when `err.status` is missing) -> `account_model_cooldown` with exact `retryAt`
 * - Explicit transport/network failure or router client-key 401 -> `connection_unreachable` (records 20 s hold)
 * - Upstream 401/403 -> `auth_expired`
 * - HTTP 404 -> `account_model_cooldown` when `modelServedByAccount` is true, else `model_not_found`
 */
export function classifyCliProxyWireError(
  conn: AdapterConnectionContext,
  account: VirtualAccountVia | null,
  err: ProviderWireError,
): ClassifiedProviderError {
  const now = err.now ?? conn.now?.() ?? Date.now();
  const rawTraceHeader = readHeaderCaseInsensitive(err.headers, "x-cpa-trace-id");
  const parsedTrace = parseCliProxyTraceId(rawTraceHeader);
  const traceId = parsedTrace ? rawTraceHeader : undefined;
  const effectiveStatus = err.status ?? extractEmbeddedHttpStatus(err.message);
  const retryAfterSec = parseRetryAfterSeconds(err.headers, err.message, now);
  const upstreamError = sanitizeCliProxyErrorText(err.message ?? err.code);

  const trace: VirtualAccountFailureTrace = {
    ...(traceId ? { traceId } : {}),
    connectionProfileId: conn.connectionProfileId,
    ...(err.profileId ? { profileId: err.profileId } : {}),
    ...(account?.ref ? { viaRef: account.ref } : {}),
    ...(err.modelId ? { modelId: err.modelId } : {}),
    ...(effectiveStatus !== undefined ? { status: effectiveStatus } : {}),
    ...(upstreamError ? { upstreamError } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  };

  const combinedText = `${err.code ?? ""} ${err.message ?? ""}`.trim();

  // Never renew or extend a connection hold from a local connection_unhealthy refusal.
  if (LOCAL_CONNECTION_HOLD_REFUSAL_RE.test(combinedText)) {
    const existing = getCliProxyConnectionHealth(conn.connectionProfileId, now);
    if (!existing.healthy) {
      return { kind: "connection_unreachable", holdUntil: existing.until, reason: existing.reason, trace };
    }
    return { kind: "upstream_error", retryable: true, reason: "connection_hold_expired", trace };
  }

  // Text codes and HTTP 429/503 cooldown signals always beat a missing status or stray networkError flag.
  const cooldownReason = matchRateLimitOrQuotaReason(err.code, err.message);
  if (effectiveStatus === 429) {
    const retryAt = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
    return { kind: "account_model_cooldown", retryAt, reason: cooldownReason ?? "rate_limit", trace };
  }
  // The router is resting the account after a provider overload: not a limit, so no cooldown, and the next account's turn.
  if ((effectiveStatus === 503 || effectiveStatus === undefined) && isRouterUpstreamOverload(combinedText)) {
    const pausedUntil = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
    return { kind: "upstream_error", retryable: true, reason: "upstream_overloaded", pausedUntil, trace };
  }
  if (effectiveStatus === 503) {
    const cooldown503 = matchCooldown503Reason(err.code, err.message);
    if (cooldown503) {
      const retryAt = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
      return { kind: "account_model_cooldown", retryAt, reason: cooldown503, trace };
    }
    return { kind: "upstream_error", retryable: true, reason: err.code?.trim() || "http_503", trace };
  }
  if (effectiveStatus === undefined && cooldownReason) {
    const retryAt = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
    return { kind: "account_model_cooldown", retryAt, reason: cooldownReason, trace };
  }

  if (effectiveStatus === 401) {
    const isUpstreamAuth = Boolean(parsedTrace) || UPSTREAM_AUTH_RE.test(combinedText);
    const isClientKeyRejection = account === null || ROUTER_CLIENT_KEY_RE.test(combinedText) || !isUpstreamAuth;
    if (isClientKeyRejection) {
      const holdUntil = recordCliProxyConnectionUnreachable(
        conn.connectionProfileId,
        now,
        "router_client_key_rejected",
        { status: effectiveStatus },
      );
      return { kind: "connection_unreachable", holdUntil, reason: "router_client_key_rejected", trace };
    }
    return { kind: "auth_expired", reason: err.code?.trim() || "upstream_401", trace };
  }

  // A vendor suspension is not a sign-in fault: say so, so nobody is sent to reconnect an account that works.
  if (effectiveStatus === 403 || effectiveStatus === undefined) {
    const suspension = parseVendorSuspension(`${err.code ?? ""} ${err.message ?? ""}`);
    if (suspension) {
      return { kind: "account_suspended", ...suspension, trace };
    }
  }

  if (effectiveStatus === 403) {
    return { kind: "auth_expired", reason: err.code?.trim() || "upstream_403", trace };
  }

  if (effectiveStatus === 404) {
    if (err.modelServedByAccount === true) {
      const retryAt = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
      return { kind: "account_model_cooldown", retryAt, reason: "upstream_404_served_model", trace };
    }
    return { kind: "model_not_found", reason: err.code?.trim() || "model_not_found", trace };
  }

  if (effectiveStatus !== undefined) {
    const retryable = effectiveStatus >= 500 || effectiveStatus === 408;
    return {
      kind: "upstream_error",
      retryable,
      reason: err.code?.trim() || `http_${effectiveStatus}`,
      trace,
    };
  }

  // No HTTP status and no cooldown/quota text code: hold the connection ONLY on an explicit network/transport
  // failure or router client-key rejection — never merely because status is undefined.
  if (ROUTER_CLIENT_KEY_RE.test(combinedText)) {
    const holdUntil = recordCliProxyConnectionUnreachable(
      conn.connectionProfileId,
      now,
      "router_client_key_rejected",
      {},
    );
    return { kind: "connection_unreachable", holdUntil, reason: "router_client_key_rejected", trace };
  }
  if (UPSTREAM_AUTH_RE.test(combinedText)) {
    return { kind: "auth_expired", reason: err.code?.trim() || "upstream_auth", trace };
  }
  if (err.networkError === true || EXPLICIT_NETWORK_ERROR_RE.test(combinedText)) {
    const holdUntil = recordCliProxyConnectionUnreachable(
      conn.connectionProfileId,
      now,
      upstreamError ?? "transport_error",
    );
    return { kind: "connection_unreachable", holdUntil, reason: "transport_error", trace };
  }

  return {
    kind: "upstream_error",
    retryable: false,
    reason: err.code?.trim() || "unknown_error",
    trace,
  };
}
