import { parseCliProxyTraceId } from "player-one/plugin-sdk/router-provider";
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
const MAX_TRACKED_CONNECTIONS = 128;
const MAX_UPSTREAM_ERROR_CHARS = 240;

type ConnectionHold = {
  reason: "connection_unreachable" | "management_held";
  until: number;
  detail?: string;
};

const connectionHolds = new Map<string, ConnectionHold>();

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
): number {
  const until = now + CLIPROXY_CONNECTION_UNREACHABLE_HOLD_MS;
  return storeConnectionHold(
    connectionProfileId,
    { reason: "connection_unreachable", until, ...(detail ? { detail } : {}) },
    now,
  );
}

/** Record an active management-key rejection/ban hold on a router connection for `connectionHealth`. */
export function recordCliProxyManagementHold(
  connectionProfileId: string,
  until: number,
  now: number = Date.now(),
): void {
  if (typeof until !== "number" || !Number.isFinite(until) || until <= now) {
    return;
  }
  storeConnectionHold(connectionProfileId, { reason: "management_held", until }, now);
}

/** Report connection-level health for a CLIProxyAPI connection profile, pruning expired holds on read. */
export function getCliProxyConnectionHealth(
  connectionProfileId: string,
  now: number = Date.now(),
  managementHeldUntil?: number,
): AdapterConnectionHealth {
  if (typeof managementHeldUntil === "number" && Number.isFinite(managementHeldUntil) && managementHeldUntil > now) {
    return { healthy: false, reason: "management_held", until: managementHeldUntil };
  }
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
  };
}

/** Clear one connection's health hold (on disconnect) or all holds (in tests). */
export function clearCliProxyConnectionHealth(connectionProfileId?: string): void {
  if (!connectionProfileId) {
    connectionHolds.clear();
    return;
  }
  connectionHolds.delete(connectionKey(connectionProfileId));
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

/** Parse Retry-After header (delta-seconds or HTTP-date) or reset text from error body into positive seconds. */
export function parseRetryAfterSeconds(
  headers: ResponseHeaderInput | undefined,
  message: string | undefined,
  now: number,
): number | undefined {
  const headerVal = readHeaderCaseInsensitive(headers, "retry-after");
  if (headerVal) {
    if (/^\d+(?:\.\d+)?$/u.test(headerVal)) {
      const secs = Number(headerVal);
      if (Number.isFinite(secs) && secs > 0) {
        return Math.ceil(secs);
      }
    }
    const parsedDate = Date.parse(headerVal);
    if (Number.isFinite(parsedDate) && parsedDate > now) {
      return Math.max(1, Math.ceil((parsedDate - now) / 1000));
    }
  }
  if (typeof message === "string" && message.trim()) {
    const durationMatch = /(?:retry\s+after|try\s+again\s+in|reset\s+in)\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/iu.exec(
      message,
    );
    if (durationMatch?.[1]) {
      const durationText = durationMatch[1];
      const part = (unit: string) => Number(new RegExp(`(\\d+(?:\\.\\d+)?)${unit}`, "iu").exec(durationText)?.[1] ?? 0);
      const total = part("h") * 3600 + part("m") * 60 + part("s");
      if (Number.isFinite(total) && total > 0) {
        return Math.ceil(total);
      }
    }
    const plainSecMatch = /retry[_-]?after[:=\s]+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds)?/iu.exec(message);
    if (plainSecMatch?.[1]) {
      const secs = Number(plainSecMatch[1]);
      if (Number.isFinite(secs) && secs > 0) {
        return Math.ceil(secs);
      }
    }
  }
  return undefined;
}

const COOLDOWN_503_CODES = new Set(["auth_unavailable", "auth_not_found", "model_cooldown"]);
const COOLDOWN_503_RE = /\b(auth_unavailable|auth_not_found|model_cooldown)\b/iu;
const UPSTREAM_AUTH_RE = /\b(oauth|token\s+expired|invalid_grant|re-?authenticate|sign[\s-]?in|session\s+expired|upstream\s+401|upstream\s+403)\b/iu;
const ROUTER_CLIENT_KEY_RE = /\b(invalid\s+api\s+key|missing\s+api\s+key|invalid\s+client\s+key|unauthorized\s+client)\b/iu;

function matchCooldown503Reason(code: string | undefined, message: string | undefined): string | undefined {
  const normalizedCode = code?.trim().toLowerCase();
  if (normalizedCode && COOLDOWN_503_CODES.has(normalizedCode)) {
    return normalizedCode;
  }
  const msgMatch = message ? COOLDOWN_503_RE.exec(message) : null;
  if (msgMatch?.[1]) {
    return msgMatch[1].toLowerCase();
  }
  if (message && /\bno\s+auth\s+available\b/iu.test(message)) {
    return "auth_unavailable";
  }
  return undefined;
}

/**
 * Classify a CLIProxyAPI wire error into the adapter contract:
 * - Transport/network failure or router client-key 401 -> `connection_unreachable` (records 20 s hold)
 * - HTTP 503 `auth_unavailable`/`auth_not_found`/`model_cooldown` (even quoting upstream 404) or HTTP 429
 *   -> `account_model_cooldown` with exact `retryAt` (NEVER `model_not_found` for served models)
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
  const retryAfterSec = parseRetryAfterSeconds(err.headers, err.message, now);
  const upstreamError = sanitizeCliProxyErrorText(err.message ?? err.code);

  const trace: VirtualAccountFailureTrace = {
    ...(traceId ? { traceId } : {}),
    connectionProfileId: conn.connectionProfileId,
    ...(err.profileId ? { profileId: err.profileId } : {}),
    ...(account?.ref ? { viaRef: account.ref } : {}),
    ...(err.modelId ? { modelId: err.modelId } : {}),
    ...(err.status !== undefined ? { status: err.status } : {}),
    ...(upstreamError ? { upstreamError } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  };

  if (err.networkError === true || err.status === undefined) {
    const holdUntil = recordCliProxyConnectionUnreachable(
      conn.connectionProfileId,
      now,
      upstreamError ?? "transport_error",
    );
    return { kind: "connection_unreachable", holdUntil, reason: "transport_error", trace };
  }

  const combinedText = `${err.code ?? ""} ${err.message ?? ""}`.trim();

  if (err.status === 401) {
    const isUpstreamAuth = Boolean(parsedTrace) || UPSTREAM_AUTH_RE.test(combinedText);
    const isClientKeyRejection = account === null || ROUTER_CLIENT_KEY_RE.test(combinedText) || !isUpstreamAuth;
    if (isClientKeyRejection) {
      const holdUntil = recordCliProxyConnectionUnreachable(
        conn.connectionProfileId,
        now,
        "router_client_key_rejected",
      );
      return { kind: "connection_unreachable", holdUntil, reason: "router_client_key_rejected", trace };
    }
    return { kind: "auth_expired", reason: err.code?.trim() || "upstream_401", trace };
  }

  if (err.status === 403) {
    return { kind: "auth_expired", reason: err.code?.trim() || "upstream_403", trace };
  }

  if (err.status === 503) {
    const cooldownReason = matchCooldown503Reason(err.code, err.message);
    if (cooldownReason) {
      const retryAt = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
      return { kind: "account_model_cooldown", retryAt, reason: cooldownReason, trace };
    }
    return { kind: "upstream_error", retryable: true, reason: err.code?.trim() || "http_503", trace };
  }

  if (err.status === 429) {
    const retryAt = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
    return { kind: "account_model_cooldown", retryAt, reason: "rate_limit", trace };
  }

  if (err.status === 404) {
    if (err.modelServedByAccount === true) {
      const retryAt = now + (retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_FALLBACK_MS);
      return { kind: "account_model_cooldown", retryAt, reason: "upstream_404_served_model", trace };
    }
    return { kind: "model_not_found", reason: err.code?.trim() || "model_not_found", trace };
  }

  const retryable = err.status >= 500 || err.status === 408;
  return {
    kind: "upstream_error",
    retryable,
    reason: err.code?.trim() || `http_${err.status}`,
    trace,
  };
}
