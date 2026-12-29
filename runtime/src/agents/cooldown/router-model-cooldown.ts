import { extractLeadingHttpStatus } from "../../shared/assistant-error-format.js";
import { bundledProviderDeclaresRouterWireBaseUrls } from "../providers/router-discovery-bundled.js";
import { isRouterUpstreamOverload } from "../providers/router-upstream-overload.js";
import { getProvider } from "../providers/store.js";
import { getVirtualAccountAdapter, type ResponseHeaderInput } from "../providers/virtual-account-adapter.js";

/** Default per-model cooldown duration when a router 429/503 carries no Retry-After or reset hint. */
export const DEFAULT_ROUTER_MODEL_COOLDOWN_MS = 60_000;
/** Upper bound on parsed Retry-After / quota-reset windows (32 days, supporting weekly/monthly resets). */
const MAX_RETRY_AFTER_SECONDS = 32 * 24 * 60 * 60;
/** Max rest for a key-wide subscription quota with a far-future reset (matches PLAYER_ONE_PLAN_MAX_REST_MS). */
const KEY_QUOTA_MAX_REST_MS = 31 * 24 * 60 * 60 * 1_000;
const MAX_UPSTREAM_ERROR_CHARS = 240;

const COOLDOWN_503_CODES = new Set(["auth_unavailable", "auth_not_found", "model_cooldown"]);
const COOLDOWN_503_RE = /\b(auth_unavailable|auth_not_found|model_cooldown)\b/iu;
const COOLING_DOWN_MODEL_RE = /\ball\s+credentials\s+for\s+model\b[^\n]{0,160}\bcooling\s+down\b/iu;
const USAGE_LIMIT_REACHED_RE = /\b(?:usage_limit_reached|usage\s+limit\s+has\s+been\s+reached)\b/iu;
const KEY_QUOTA_EXHAUSTED_RE = /^\s*api\s+key\s+subscription\s+quota\s+exhausted\b/iu;
const KEY_CONCURRENCY_LIMIT_RE = /^\s*api\s+key\s+concurrency\s+limit\s+reached\b/iu;
const KEY_MODEL_NOT_ALLOWED_RE = /^\s*api\s+key\s+is\s+not\s+allowed\s+to\s+use\s+model\b/iu;
const FAR_QUOTA_RESET_RE = /\bquota\s+resets?\s+at\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2}))/iu;

export type ClientKeyRouterFailureClassification =
  | {
      kind: "model_cooldown";
      modelId: string;
      retryAt: number;
      /** True only when the router/provider actually stated the reset time (not Arc's default cooldown). */
      untilGiven?: true;
      reason: string;
      upstreamError?: string;
    }
  | {
      /** The router is resting the model after a provider overload, until `pausedUntil`. Not a limit. */
      kind: "upstream_overloaded";
      pausedUntil: number;
      reason: "upstream_overloaded";
      upstreamError?: string;
    }
  | {
      kind: "key_quota_exhausted";
      retryAt?: number;
      reason: "key_quota_exhausted";
      upstreamError?: string;
    }
  | {
      kind: "key_concurrency_throttle";
      retryAt?: number;
      reason: "concurrency_limit";
      upstreamError?: string;
    }
  | {
      kind: "model_not_allowed_for_key";
      modelId: string;
      reason: "model_not_allowed";
      upstreamError?: string;
    };

/**
 * True when `provider` is a multi-upstream router connection (CLIProxyAPI, Player One Provider,
 * Player One Trial, a custom-named router row backed by a router type or `routerPanel`, or a
 * provider backed by a registered `VirtualAccountAdapter`). Direct single-vendor providers
 * return `false` and keep today's account-wide cooldown behavior.
 */
export function isClientKeyRouterProvider(provider: string | undefined): boolean {
  const normalized = provider?.trim().toLowerCase() ?? "";
  if (!normalized) {
    return false;
  }
  if (bundledProviderDeclaresRouterWireBaseUrls({ id: normalized }) || getVirtualAccountAdapter(normalized)) {
    return true;
  }
  try {
    const record = getProvider(normalized);
    if (!record) {
      return false;
    }
    return Boolean(
      bundledProviderDeclaresRouterWireBaseUrls({ id: normalized, type: record.type }) ||
      (record.type && getVirtualAccountAdapter(record.type)) ||
      record.meta?.routerPanel,
    );
  } catch {
    return false;
  }
}

function readHeaderCaseInsensitive(headers: ResponseHeaderInput | undefined, name: string): string | undefined {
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

function sanitizeRouterErrorText(raw: string | undefined): string | undefined {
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
      const fromNested = parseRetryAfterFromJsonObject(nested, now, depth + 1);
      if (fromNested !== undefined) {
        return fromNested;
      }
    }
    const fromText = parseRetryAfterFromText(rec.last_upstream_error, now);
    if (fromText !== undefined) {
      return fromText;
    }
  }
  return undefined;
}

/**
 * Parse Retry-After header or JSON/text reset fields (`resets_in_seconds`, `reset_seconds`,
 * `reset_time`, `resets_at`, `Quota resets at ...`, etc.) into positive seconds.
 */
export function parseRouterRetryAfterSeconds(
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

type RouterErrorEnvelope = {
  type?: string;
  code?: string;
  message?: string;
  model?: string;
  lastUpstreamError?: string;
};

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Extract fields from OpenAI (`{ error: {...} }`), Anthropic (`{ type: "error", error: {...} }`), or flat `{...}` JSON. */
function parseRouterErrorEnvelope(message: string | undefined): RouterErrorEnvelope | undefined {
  if (!message) {
    return undefined;
  }
  const parsed = tryParseEmbeddedJson(message);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const root = parsed as Record<string, unknown>;
  const inner =
    root.error && typeof root.error === "object" && !Array.isArray(root.error)
      ? (root.error as Record<string, unknown>)
      : root;
  return {
    type: asString(inner.type) ?? (inner !== root && root.type !== "error" ? asString(root.type) : undefined),
    code: asString(inner.code) ?? asString(root.code),
    message: asString(inner.message) ?? asString(root.message),
    model: asString(inner.model) ?? asString(root.model),
    lastUpstreamError: asString(inner.last_upstream_error) ?? asString(root.last_upstream_error),
  };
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

function isKeyBillingRateLimitEnvelope(envelope: RouterErrorEnvelope | undefined, code: string | undefined): boolean {
  const errType = envelope?.type?.toLowerCase();
  const errCode = (envelope?.code ?? code)?.toLowerCase();
  return errType === "rate_limit_error" || errCode === "rate_limit_exceeded";
}

/**
 * Classify a wire failure on a client-key-only router connection (`cliproxy`, `player-one-provider`,
 * the Player One Trial provider, or custom CLIProxyAPI router rows) so per-model upstream quotas and router
 * `model_cooldown` errors cool ONLY that model, while client-key-wide limits and auth refusals
 * keep whole-profile handling.
 */
export function classifyClientKeyRouterFailure(params: {
  status?: number;
  code?: string;
  message?: string;
  headers?: ResponseHeaderInput;
  modelId?: string;
  now: number;
}): ClientKeyRouterFailureClassification | undefined {
  const rawMessage = params.message?.trim() ?? "";
  const bareParenStatus = /^\((\d{3})\)\s*:?/u.exec(rawMessage);
  const parsedParenStatus = bareParenStatus?.[1] ? Number(bareParenStatus[1]) : undefined;
  const effectiveStatus =
    params.status ??
    (rawMessage ? extractLeadingHttpStatus(rawMessage)?.code : undefined) ??
    (parsedParenStatus !== undefined && parsedParenStatus >= 400 && parsedParenStatus <= 599
      ? parsedParenStatus
      : undefined);
  const envelope = parseRouterErrorEnvelope(rawMessage);
  const effectiveCode = envelope?.code ?? params.code?.trim();
  const effectiveType = envelope?.type;
  const bodyMessage = envelope?.message ?? rawMessage;
  const upstreamError = sanitizeRouterErrorText(rawMessage || effectiveCode);
  const retryAfterSec = parseRouterRetryAfterSeconds(params.headers, rawMessage, params.now);
  const retryAt = retryAfterSec !== undefined ? params.now + retryAfterSec * 1000 : undefined;
  const modelId = params.modelId?.trim() || envelope?.model;

  // cpa-key-billing 403 model rule ("API key is not allowed to use model ..."): per-model refusal, never a whole-profile bench.
  if (
    effectiveStatus === 403 &&
    effectiveType?.toLowerCase() === "permission_error" &&
    effectiveCode?.toLowerCase() === "insufficient_quota" &&
    KEY_MODEL_NOT_ALLOWED_RE.test(bodyMessage) &&
    modelId
  ) {
    return {
      kind: "model_not_allowed_for_key",
      modelId,
      reason: "model_not_allowed",
      ...(upstreamError ? { upstreamError } : {}),
    };
  }

  // Never intercept auth/401/403/402/other whole-account failures: those still bench the profile.
  if (effectiveStatus === 401 || effectiveStatus === 402 || effectiveStatus === 403) {
    return undefined;
  }

  // cpa-key-billing client-key-wide 429s apply to every model on this key.
  if (effectiveStatus === 429 && isKeyBillingRateLimitEnvelope(envelope, params.code)) {
    if (KEY_CONCURRENCY_LIMIT_RE.test(bodyMessage)) {
      return {
        kind: "key_concurrency_throttle",
        ...(retryAt !== undefined ? { retryAt } : {}),
        reason: "concurrency_limit",
        ...(upstreamError ? { upstreamError } : {}),
      };
    }
    if (KEY_QUOTA_EXHAUSTED_RE.test(bodyMessage)) {
      let keyRetryAt = retryAt;
      if (keyRetryAt === undefined) {
        const farResetMatch = FAR_QUOTA_RESET_RE.exec(bodyMessage);
        const parsedFarReset = farResetMatch?.[1] ? Date.parse(farResetMatch[1]) : Number.NaN;
        if (Number.isFinite(parsedFarReset) && parsedFarReset > params.now) {
          keyRetryAt = Math.min(parsedFarReset, params.now + KEY_QUOTA_MAX_REST_MS);
        }
      } else {
        keyRetryAt = Math.min(keyRetryAt, params.now + KEY_QUOTA_MAX_REST_MS);
      }
      return {
        kind: "key_quota_exhausted",
        ...(keyRetryAt !== undefined ? { retryAt: keyRetryAt } : {}),
        reason: "key_quota_exhausted",
        ...(upstreamError ? { upstreamError } : {}),
      };
    }
  }

  // The router is resting the model after a provider overload: not a limit, so nothing is cooled.
  if (
    (effectiveStatus === 503 || effectiveStatus === undefined) &&
    isRouterUpstreamOverload(`${effectiveCode ?? ""} ${rawMessage}`)
  ) {
    return {
      kind: "upstream_overloaded",
      pausedUntil: retryAt ?? params.now + DEFAULT_ROUTER_MODEL_COOLDOWN_MS,
      reason: "upstream_overloaded",
      ...(upstreamError ? { upstreamError } : {}),
    };
  }

  const cooldown503 = matchCooldown503Reason(effectiveCode, rawMessage);
  const isUsageLimit =
    effectiveType?.toLowerCase() === "usage_limit_reached" ||
    effectiveCode?.toLowerCase() === "usage_limit_reached" ||
    USAGE_LIMIT_REACHED_RE.test(rawMessage);

  // Per-model router 429, CLIProxyAPI 503 model_cooldown/auth_unavailable, or body-only model_cooldown/usage_limit_reached.
  const isPerModelLimit =
    effectiveStatus === 429 ||
    (effectiveStatus === 503 && cooldown503 !== undefined) ||
    (effectiveStatus === undefined && (cooldown503 !== undefined || isUsageLimit));

  if (isPerModelLimit && modelId) {
    const reason = cooldown503 ?? (isUsageLimit ? "usage_limit_reached" : "rate_limit");
    return {
      kind: "model_cooldown",
      modelId,
      retryAt: retryAt ?? params.now + DEFAULT_ROUTER_MODEL_COOLDOWN_MS,
      ...(retryAfterSec !== undefined ? { untilGiven: true as const } : {}),
      reason,
      ...(upstreamError ? { upstreamError } : {}),
    };
  }

  return undefined;
}
