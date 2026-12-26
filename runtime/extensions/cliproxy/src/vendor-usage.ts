/**
 * Per-account vendor usage reads through CLIProxyAPI's `POST /v8/management/requests/api-call` (T-aefecd2d6b9a).
 *
 * Each derived Claude, Codex, Antigravity, Kimi, or Grok/xAI sign-in behind a router joins
 * `ProviderUsageOrchestrator` under its own `profileId` (`cliproxy:aN`). This module sends only allow-listed vendor
 * usage requests from `CLIPROXY_VENDOR_USAGE_TARGETS` through the router (where the router substitutes `$TOKEN$`),
 * unwraps the `{ status_code, header, body }` envelope, and normalizes the response into ordinary `UsageWindow`s.
 */
import {
  addCodexResetDetails,
  buildUsageErrorSnapshot,
  buildUsageHttpErrorSnapshot,
  clampPercent,
  didUsageShowResetOrTierChange,
  parseClaudeUsagePayload,
  parseCodexUsagePayload,
  withTimeout,
  type ProviderLimitResets,
  type ProviderUsageAccountStatus,
  type ProviderUsageBalance,
  type ProviderUsageExtraUsage,
  type ProviderUsageLimitReached,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "player-one/plugin-sdk/provider-usage";
import {
  isValidAntigravityProjectId,
  requestCliProxyManagement,
  requestCliProxyVendorUsage,
  resolveCliProxyManagementRoot,
  type CliProxyVendorUsageTarget,
} from "./management-api.js";
import {
  cacheTransientAntigravityProjectId,
  cacheTransientClaudePlan,
  CLIPROXY_USAGE_LABEL,
  lookupTransientClaudePlan,
  lookupTransientRouterAccountHints,
  managementKeyRejectedFields,
  parseCliProxyQuotaFetch,
  recordTransientRouterAccountHints,
  settlePassedWindows,
  updateTransientClaudePlanObservation,
  type RouterAccountProfileData,
  type TransientRouterAccountHints,
} from "./usage.js";
import { CLIPROXY_PROVIDER_ID } from "./wires.js";

/** Minimum slot before retrying a vendor 401 ("Signed out"), matching the 10-minute vendor refresh cadence. */
export const CLIPROXY_VENDOR_USAGE_INTERVAL_MS = 10 * 60 * 1000;
/** Short abort cap for the best-effort `/api/oauth/profile` tier read so a slow profile never drops valid usage windows. */
export const CLIPROXY_CLAUDE_PROFILE_TIMEOUT_MS = 1_500;
const MIN_CLAUDE_PROFILE_REMAINING_MS = 50;
/** Abort cap for the list of a ChatGPT account's limit resets: a slow one never drops valid usage windows. */
const CODEX_RESET_DETAILS_TIMEOUT_MS = 2_000;
const MIN_CODEX_RESET_DETAILS_REMAINING_MS = 50;

export type CliProxyVendorUsageAccountType = "claude" | "codex" | "antigravity" | "kimi" | "xai";

export type CliProxyVendorUsageAccount = {
  ref: string;
  type: CliProxyVendorUsageAccountType;
  prefix: string;
  plan?: string;
};

export type ApiCallEnvelope = {
  status_code: number;
  header?: Record<string, unknown>;
  body?: string;
};

type VendorCallResult =
  | { kind: "outer-rejected"; snapshot: ProviderUsageSnapshot }
  | { kind: "outer-error"; status: number; snapshot: ProviderUsageSnapshot }
  | { kind: "bad-envelope" }
  | { kind: "inner-401"; snapshot: ProviderUsageSnapshot }
  | { kind: "inner-429"; snapshot: ProviderUsageSnapshot }
  | { kind: "inner-error"; status: number; snapshot: ProviderUsageSnapshot }
  | { kind: "ok"; status: number; rawBody: string; json: unknown; jsonValid: boolean };

const DAY_MS = 24 * 60 * 60 * 1000;
const KIMI_FIXED_POINT_CENTS = 1_000_000;

const ANTIGRAVITY_QUOTA_TARGETS: readonly CliProxyVendorUsageTarget[] = [
  "antigravityDaily",
  "antigravitySandbox",
  "antigravityProd",
];

const ANTIGRAVITY_TIER_NAMES: Readonly<Record<string, string>> = {
  "free-tier": "free",
  "g1-pro-tier": "pro",
  "g1-ultra-tier": "ultra",
  "g1-ultra-lite-tier": "ultra-lite",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "string" && value.trim() && !/^\d+(?:\.\d+)?$/u.test(value.trim())) {
    const trimmed = value.trim().replace(/(\.\d{6})\d+/u, "$1");
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const numeric = finiteNumber(value);
  if (numeric === undefined || numeric <= 0) {
    return undefined;
  }
  return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
}

/** The relay's answer: the vendor's own status, headers and body. Null when it is not one. */
export function parseEnvelope(raw: unknown): ApiCallEnvelope | null {
  if (!isRecord(raw)) {
    return null;
  }
  const statusCode = raw.status_code;
  if (typeof statusCode !== "number" || !Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    return null;
  }
  const header = isRecord(raw.header) ? raw.header : undefined;
  const body = typeof raw.body === "string" ? raw.body : "";
  return { status_code: statusCode, header, body };
}

function buildInnerHeaders(raw: Record<string, unknown> | undefined): Headers {
  const headers = new Headers();
  if (!raw) {
    return headers;
  }
  for (const [name, value] of Object.entries(raw)) {
    const entries = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : typeof value === "string"
        ? [value]
        : [];
    for (const entry of entries) {
      try {
        headers.append(name, entry);
      } catch {
        // Ignore malformed upstream header names/values rather than failing the whole read.
      }
    }
  }
  return headers;
}

function signedOutAccountSnapshot(now: number): ProviderUsageSnapshot {
  const issue = {
    reason: "auth" as const,
    severity: "error" as const,
    title: "Signed out",
    message: "This account behind CLIProxyAPI needs a fresh sign-in in the router's panel.",
    action: "review_setup" as const,
    actionLabel: "Open Accounts",
    detail: "HTTP 401",
    attention: true,
  };
  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: [],
    error: "Signed out",
    status: "needs-sign-in",
    issue,
    refreshIssue: {
      message: "Signed out",
      observedAt: now,
      // Hold until the next 10-minute slot so a vendor 401 never triggers fast retries.
      retryAt: now + CLIPROXY_VENDOR_USAGE_INTERVAL_MS,
      issue,
    },
  };
}

function applyBlockingMarks(
  windows: readonly UsageWindow[],
  extraUsage: ProviderUsageExtraUsage | undefined,
): { windows: UsageWindow[]; blocked: boolean } {
  if (extraUsage?.canServe === true) {
    return { windows: [...windows], blocked: false };
  }
  let accountWideBlocked = false;
  let hasAccountWideWindow = false;
  const groupBlocked = new Map<string, boolean>();
  const marked = windows.map((window) => {
    const atLimit = window.usedPercent >= 100 || window.blocked === true;
    if (window.accountWide === false) {
      const group = window.label.split(" · ")[0] ?? window.label;
      groupBlocked.set(group, (groupBlocked.get(group) ?? false) || atLimit);
      if (!atLimit) {
        return window;
      }
      const retryAt = window.retryAt ?? window.resetAt;
      return {
        ...window,
        usedPercent: Math.max(window.usedPercent, 100),
        blocked: true,
        ...(retryAt !== undefined ? { retryAt } : {}),
      };
    }
    hasAccountWideWindow = true;
    if (!atLimit) {
      return window;
    }
    accountWideBlocked = true;
    const retryAt = window.retryAt ?? window.resetAt;
    return {
      ...window,
      usedPercent: Math.max(window.usedPercent, 100),
      blocked: true,
      ...(retryAt !== undefined ? { retryAt } : {}),
    };
  });
  // Multi-group accounts (Antigravity: Gemini Models + Claude and GPT models) stay active while any group still
  // serves, and read blocked only when every reported group is blocked (matching `servingGroupsLift` in `usage.ts`).
  const allGroupsBlocked =
    !hasAccountWideWindow && groupBlocked.size > 0 && [...groupBlocked.values()].every((isBlocked) => isBlocked);
  return { windows: marked, blocked: accountWideBlocked || allGroupsBlocked };
}

/**
 * Forgiving fallback for vendors without live verified accounts on the router (Kimi, Grok/xAI) or when a 200 payload
 * carries an unrecognised shape: shows the router's own signals/state rather than turning the tile into an error.
 */
function buildForgivingRouterFallbackSnapshot(params: {
  fallback?: TransientRouterAccountHints["routerAccountFallback"];
  plan?: string;
  now: number;
}): ProviderUsageSnapshot {
  const settled = params.fallback ? settlePassedWindows(params.fallback.windows, params.now) : [];
  const { windows, blocked } = applyBlockingMarks(settled, undefined);
  const status: ProviderUsageAccountStatus = params.fallback?.status ?? (blocked ? "blocked" : "active");
  const effectiveStatus: ProviderUsageAccountStatus = status === "active" && blocked ? "blocked" : status;
  const plan = params.plan ?? params.fallback?.plan;
  const retryAt =
    typeof params.fallback?.retryAt === "number" && Number.isFinite(params.fallback.retryAt)
      ? params.fallback.retryAt
      : undefined;
  const externalCooldown =
    retryAt !== undefined && retryAt > params.now && (effectiveStatus === "cooling" || effectiveStatus === "blocked")
      ? { until: retryAt, reason: effectiveStatus === "cooling" ? "rate_limit" : "quota_blocked" }
      : undefined;
  const error =
    effectiveStatus === "disabled"
      ? "Disabled in CLIProxyAPI"
      : effectiveStatus === "needs-sign-in"
        ? "Signed out"
        : effectiveStatus === "error"
          ? "Account unavailable"
          : undefined;
  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows,
    status: effectiveStatus,
    ...(externalCooldown ? { externalCooldown } : {}),
    ...(error ? { error } : {}),
    ...(plan ? { plan } : {}),
  };
}

async function callVendorTarget(params: {
  root: URL;
  vendor: CliProxyVendorUsageTarget;
  authIndex: string;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  now: number;
  heldUntil?: () => number | undefined;
  accountId?: string;
  projectId?: string;
  userId?: string;
}): Promise<VendorCallResult> {
  const res = await requestCliProxyVendorUsage({
    root: params.root,
    vendor: params.vendor,
    authIndex: params.authIndex,
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
    ...(params.accountId ? { accountId: params.accountId } : {}),
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(params.userId ? { userId: params.userId } : {}),
  });
  // Outer 401/403 is the router refusing the management key (or IP ban), held on the shared hold in management-hold.ts.
  if (res.status === 401 || res.status === 403) {
    return {
      kind: "outer-rejected",
      snapshot: managementKeyRejectedFields(
        res.status,
        (await res.text().catch(() => "")).slice(0, 400),
        params.now,
        params.heldUntil?.(),
      ),
    };
  }
  if (!res.ok) {
    return {
      kind: "outer-error",
      status: res.status,
      snapshot: buildUsageHttpErrorSnapshot({
        provider: CLIPROXY_PROVIDER_ID,
        status: res.status,
        response: res,
        now: params.now,
      }),
    };
  }
  const envelope = parseEnvelope((await res.json().catch(() => null)) as unknown);
  if (!envelope) {
    return { kind: "bad-envelope" };
  }
  if (envelope.status_code === 401) {
    return { kind: "inner-401", snapshot: signedOutAccountSnapshot(params.now) };
  }
  const innerHeaders = buildInnerHeaders(envelope.header);
  if (envelope.status_code < 200 || envelope.status_code >= 300) {
    const syntheticStatus = envelope.status_code >= 200 && envelope.status_code <= 599 ? envelope.status_code : 502;
    const syntheticResponse = new Response(envelope.body ?? "", {
      status: syntheticStatus,
      headers: innerHeaders,
    });
    const snapshot = buildUsageHttpErrorSnapshot({
      provider: CLIPROXY_PROVIDER_ID,
      status: envelope.status_code,
      response: syntheticResponse,
      now: params.now,
    });
    if (envelope.status_code === 429) {
      return { kind: "inner-429", snapshot };
    }
    return { kind: "inner-error", status: envelope.status_code, snapshot };
  }
  const rawBody = envelope.body ?? "";
  try {
    return { kind: "ok", status: envelope.status_code, rawBody, json: JSON.parse(rawBody) as unknown, jsonValid: true };
  } catch {
    return { kind: "ok", status: envelope.status_code, rawBody, json: undefined, jsonValid: false };
  }
}

/**
 * Extract the branded Claude subscription tier from Anthropic's `GET /api/oauth/profile` payload for usage snapshots.
 *
 * Returns a value from a closed set ("Claude Pro", "Claude Max", "Claude Max 5x", "Claude Max 20x",
 * "Claude Team", "Claude Enterprise", "Claude Free") or `undefined`. Never reflects emails, names, UUIDs,
 * organisation names, or arbitrary strings onto read-scoped `usage.status` snapshots.
 */
export function parseClaudeProfilePlan(payload: unknown): string | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const account = isRecord(payload.account) ? payload.account : undefined;
  if (!account) {
    return undefined;
  }
  const org = isRecord(payload.organization) ? payload.organization : {};
  if (account.has_claude_max === true) {
    const tierSources = [org.rate_limit_tier, org.organization_type, org.seat_tier]
      .filter((value): value is string => typeof value === "string")
      .join(" ");
    if (/20\s*x/iu.test(tierSources)) {
      return "Claude Max 20x";
    }
    if (/5\s*x/iu.test(tierSources)) {
      return "Claude Max 5x";
    }
    return "Claude Max";
  }
  if (account.has_claude_pro === true) {
    return "Claude Pro";
  }
  if (typeof account.has_claude_max === "boolean" || typeof account.has_claude_pro === "boolean") {
    const orgType = typeof org.organization_type === "string" ? org.organization_type : "";
    if (/enterprise/iu.test(orgType)) {
      return "Claude Enterprise";
    }
    if (/team/iu.test(orgType)) {
      return "Claude Team";
    }
    return "Claude Free";
  }
  return undefined;
}

/**
 * Extract non-secret Claude account and organisation details from Anthropic's `GET /api/oauth/profile` payload
 * for operator-scoped `onboard.status` account windows, matching direct Anthropic accounts (`account-identity.ts`).
 */
export function parseClaudeProfile(payload: unknown, now: number): RouterAccountProfileData | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const account = isRecord(payload.account) ? payload.account : undefined;
  if (!account) {
    return undefined;
  }
  const org = isRecord(payload.organization) ? payload.organization : {};
  const application = isRecord(payload.application) ? payload.application : {};
  const email = text(account.email);
  const accountId = text(account.uuid);
  const planLabel = parseClaudeProfilePlan(payload);
  if (!email && !accountId && !planLabel) {
    return undefined;
  }
  const plan =
    account.has_claude_max === true
      ? "max"
      : account.has_claude_pro === true
        ? "pro"
        : typeof account.has_claude_max === "boolean" || typeof account.has_claude_pro === "boolean"
          ? "free"
          : undefined;
  const details: Record<string, unknown> = {
    ...(text(account.display_name) ? { displayName: text(account.display_name) } : {}),
    ...(text(account.created_at) ? { createdAt: text(account.created_at) } : {}),
    ...(typeof account.has_claude_pro === "boolean" ? { hasClaudePro: account.has_claude_pro } : {}),
    ...(typeof account.has_claude_max === "boolean" ? { hasClaudeMax: account.has_claude_max } : {}),
    ...(text(org.organization_type) ? { organizationType: text(org.organization_type) } : {}),
    ...(text(org.billing_type) ? { billingType: text(org.billing_type) } : {}),
    ...(text(org.subscription_status) ? { subscriptionStatus: text(org.subscription_status) } : {}),
    ...(typeof org.has_extra_usage_enabled === "boolean" ? { hasExtraUsageEnabled: org.has_extra_usage_enabled } : {}),
    ...(text(org.seat_tier) ? { seatTier: text(org.seat_tier) } : {}),
    ...(text(org.rate_limit_tier) ? { rateLimitTier: text(org.rate_limit_tier) } : {}),
    ...(text(org.uuid) ? { organizationUuid: text(org.uuid) } : {}),
    ...(text(application.name) ? { application: text(application.name) } : {}),
  };
  return {
    provider: "anthropic",
    profileSource: "oauth",
    ...(email ? { email } : {}),
    ...(text(account.full_name) ? { name: text(account.full_name) } : {}),
    ...(plan ? { plan } : {}),
    ...(planLabel ? { planLabel } : {}),
    ...(text(org.name) ? { orgName: text(org.name) } : {}),
    ...(text(org.rate_limit_tier) ? { rateTier: text(org.rate_limit_tier) } : {}),
    ...(accountId ? { accountId } : {}),
    fetchedAt: now,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

/** Parse Antigravity's `loadCodeAssist` response for plan label and optional `cloudaicompanionProject`. */
export function parseAntigravityLoadCodeAssist(payload: unknown): {
  plan?: string;
  projectId?: string;
} {
  if (!isRecord(payload)) {
    return {};
  }
  const readTier = (raw: unknown): { id?: string; name?: string } | undefined =>
    isRecord(raw) ? { id: text(raw.id), name: text(raw.name) } : undefined;
  const paid = readTier(payload.paidTier ?? payload.paid_tier);
  const current = readTier(payload.currentTier ?? payload.current_tier);
  const chosen = paid?.id ? paid : current;
  const plan = chosen?.name ?? (chosen?.id ? (ANTIGRAVITY_TIER_NAMES[chosen.id] ?? chosen.id) : undefined);
  const rawProject = text(payload.cloudaicompanionProject ?? payload.cloudaicompanion_project);
  const projectId = rawProject && isValidAntigravityProjectId(rawProject) ? rawProject : undefined;
  return {
    ...(plan ? { plan } : {}),
    ...(projectId ? { projectId } : {}),
  };
}

function kimiDurationLabel(duration: number | undefined, rawUnit: unknown): string | undefined {
  if (duration === undefined || duration <= 0) {
    return undefined;
  }
  const unit =
    typeof rawUnit === "string"
      ? rawUnit
          .trim()
          .toUpperCase()
          .replace(/^TIME_UNIT_/u, "")
      : "";
  if (unit === "SECOND" || unit === "SECONDS") {
    return `${duration}s`;
  }
  if (!unit || unit === "MINUTE" || unit === "MINUTES") {
    return duration >= 60 && duration % 60 === 0 ? `${duration / 60}h` : `${duration}m`;
  }
  if (unit === "HOUR" || unit === "HOURS") {
    return `${duration}h`;
  }
  if (unit === "DAY" || unit === "DAYS") {
    return duration === 1 ? "Day" : `${duration}d`;
  }
  if (unit === "WEEK" || unit === "WEEKS") {
    return duration === 1 ? "Week" : `${duration}w`;
  }
  return undefined;
}

function kimiResetAt(record: Record<string, unknown>, now: number): number | undefined {
  for (const key of ["reset_at", "resetAt", "reset_time", "resetTime"] as const) {
    const parsed = parseTimestampMs(record[key]);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  for (const key of ["reset_in", "resetIn", "ttl"] as const) {
    const seconds = finiteNumber(record[key]);
    if (seconds !== undefined && seconds > 0) {
      return now + seconds * 1000;
    }
  }
  return undefined;
}

function kimiBuildWindow(record: Record<string, unknown>, label: string, now: number): UsageWindow | undefined {
  const limit = finiteNumber(record.limit);
  let used = finiteNumber(record.used);
  if (used === undefined && limit !== undefined) {
    const remaining = finiteNumber(record.remaining);
    if (remaining !== undefined) {
      used = limit - remaining;
    }
  }
  if (used === undefined || limit === undefined || limit <= 0) {
    return undefined;
  }
  const resetAt = kimiResetAt(record, now);
  return {
    label,
    usedPercent: clampPercent((used / limit) * 100),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function kimiFixedPointToCents(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  if (numeric === undefined || numeric < 0) {
    return undefined;
  }
  const cents = numeric / KIMI_FIXED_POINT_CENTS;
  if (cents > 0 && cents < 1) {
    return 1;
  }
  return Math.round(cents);
}

function kimiMoneyCurrency(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.currency !== "string") {
    return undefined;
  }
  const currency = value.currency.trim().toUpperCase();
  return /^[A-Z]{3}$/u.test(currency) ? currency : undefined;
}

function kimiBoosterBalance(value: unknown): ProviderUsageBalance | undefined {
  if (!isRecord(value) || !isRecord(value.balance) || value.balance.type !== "BOOSTER") {
    return undefined;
  }
  const totalCents = kimiFixedPointToCents(value.balance.amount);
  if (totalCents === undefined || totalCents <= 0) {
    return undefined;
  }
  const balanceCents = kimiFixedPointToCents(value.balance.amountLeft) ?? 0;
  const currency = kimiMoneyCurrency(value.monthlyChargeLimit) ?? kimiMoneyCurrency(value.monthlyUsed) ?? "USD";
  return {
    label: "Extra Usage",
    amount: (balanceCents / 100).toFixed(2),
    currency,
  };
}

/**
 * Parse Kimi Code `/coding/v1/usages` payload supporting both `extensions/kimi-coding/usage.ts` and CLIProxyAPI
 * v8.0.52 `/management.html` (`limits[]`, `usage`, `usages.limit_month_total`, `boosterWallet`).
 */
export function parseKimiUsagePayload(
  payload: unknown,
  now: number,
): { windows: UsageWindow[]; balance?: ProviderUsageBalance } {
  if (!isRecord(payload)) {
    return { windows: [] };
  }
  const windows: UsageWindow[] = [];
  if (isRecord(payload.usage)) {
    const label = text(payload.usage.name) ?? text(payload.usage.title) ?? "Week";
    const summary = kimiBuildWindow(payload.usage, label, now);
    if (summary) {
      windows.push(summary);
    }
  }
  if (Array.isArray(payload.limits)) {
    payload.limits.forEach((entry, index) => {
      if (!isRecord(entry)) {
        return;
      }
      const detail = isRecord(entry.detail) ? entry.detail : entry;
      const win = isRecord(entry.window) ? entry.window : {};
      const duration = finiteNumber(win.duration ?? entry.duration ?? detail.duration);
      const timeUnit = win.timeUnit ?? entry.timeUnit ?? detail.timeUnit;
      const label =
        text(detail.name) ??
        text(detail.title) ??
        text(entry.name) ??
        text(entry.title) ??
        text(entry.scope) ??
        kimiDurationLabel(duration, timeUnit) ??
        `Limit ${index + 1}`;
      const built = kimiBuildWindow(detail, label, now);
      if (built) {
        windows.push(built);
      }
    });
  }
  const usages = isRecord(payload.usages) ? payload.usages : undefined;
  const monthly = isRecord(usages?.limit_month_total) ? usages.limit_month_total : undefined;
  const usedRatio = finiteNumber(monthly?.used_ratio);
  if (monthly && usedRatio !== undefined) {
    const resetAt = kimiResetAt(monthly, now);
    windows.push({
      label: "Month",
      usedPercent: clampPercent(Math.round(usedRatio * 10_000) / 100),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  const deduped = windows.filter(
    (window, index, list) =>
      list.findIndex((candidate) => candidate.label === window.label && candidate.resetAt === window.resetAt) === index,
  );
  const balance = kimiBoosterBalance(payload.boosterWallet);
  return { windows: deduped, ...(balance ? { balance } : {}) };
}

function parseKimiMePlan(payload: unknown): string | undefined {
  if (!isRecord(payload) || !text(payload.user_id)) {
    return undefined;
  }
  return text(payload.user_level_name);
}

/** A number as Grok/xAI sends it: plain (`5`, `"5"`) or wrapped protobuf-JSON (`{ val: 5 }`). */
function readXaiNumber(value: unknown): number | undefined {
  return finiteNumber(isRecord(value) ? value.val : value);
}

function xaiAllowanceLabel(periodType: string | undefined, start: number | undefined, end: number | undefined): string {
  const lower = periodType?.toLowerCase() ?? "";
  if (lower.includes("weekly")) {
    return "Week";
  }
  if (lower.includes("monthly")) {
    return "Month";
  }
  if (start !== undefined && end !== undefined && end > start) {
    const days = (end - start) / DAY_MS;
    if (days >= 6 && days <= 8) {
      return "Week";
    }
    if (days >= 0.9 && days <= 1.1) {
      return "Day";
    }
    if (days >= 27 && days <= 32) {
      return "Month";
    }
  }
  return "Allowance";
}

type ParsedXaiConfig = {
  periodType: "weekly" | "monthly" | "unknown";
  usagePercent?: number;
  start?: number;
  end?: number;
  productWindows: UsageWindow[];
  monthlyLimit?: number;
  used?: number;
  onDemandCap?: number;
  onDemandUsed?: number;
  prepaidBalance?: number;
};

function parseSingleXaiConfig(payload: unknown): ParsedXaiConfig | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const config = isRecord(payload.config) ? payload.config : payload;
  const period = isRecord(config.currentPeriod)
    ? config.currentPeriod
    : isRecord(config.current_period)
      ? config.current_period
      : undefined;
  const rawPeriodType = text(period?.type)?.toLowerCase() ?? "";
  const detectedPeriodType: "weekly" | "monthly" | "unknown" = rawPeriodType.includes("weekly")
    ? "weekly"
    : rawPeriodType.includes("monthly")
      ? "monthly"
      : "unknown";
  const creditUsagePercent = readXaiNumber(config.creditUsagePercent ?? config.credit_usage_percent);
  const monthlyLimit = readXaiNumber(config.monthlyLimit ?? config.monthly_limit);
  const used = readXaiNumber(config.used);
  const onDemandCap = readXaiNumber(config.onDemandCap ?? config.on_demand_cap);
  const onDemandUsed = readXaiNumber(config.onDemandUsed ?? config.on_demand_used);
  const prepaidBalance = readXaiNumber(config.prepaidBalance ?? config.prepaid_balance);

  const periodStart = parseTimestampMs(
    period?.start ?? period?.startTime ?? config.billingPeriodStart ?? config.billing_period_start,
  );
  const periodEnd = parseTimestampMs(
    period?.end ?? period?.endTime ?? config.billingPeriodEnd ?? config.billing_period_end,
  );

  const rawProducts = config.productUsage ?? config.product_usage;
  const productWindows: UsageWindow[] = [];
  if (Array.isArray(rawProducts)) {
    rawProducts.forEach((entry, index) => {
      if (!isRecord(entry)) {
        return;
      }
      const pct = readXaiNumber(entry.usagePercent ?? entry.usage_percent);
      if (pct === undefined) {
        return;
      }
      productWindows.push({
        label: text(entry.product) ?? `Product ${index + 1}`,
        usedPercent: clampPercent(pct),
        accountWide: false,
        ...(periodEnd !== undefined ? { resetAt: periodEnd } : {}),
      });
    });
  }

  const hasCredit =
    creditUsagePercent !== undefined ||
    detectedPeriodType === "weekly" ||
    productWindows.length > 0 ||
    period !== undefined;
  const hasMonthly =
    monthlyLimit !== undefined || used !== undefined || onDemandCap !== undefined || periodEnd !== undefined;
  if (!hasCredit && !hasMonthly && prepaidBalance === undefined) {
    return undefined;
  }

  const includedUsed =
    used === undefined
      ? undefined
      : monthlyLimit !== undefined && monthlyLimit > 0
        ? Math.min(used, monthlyLimit)
        : used;
  const monthlyPercent =
    monthlyLimit !== undefined && monthlyLimit > 0 && includedUsed !== undefined
      ? (includedUsed / monthlyLimit) * 100
      : undefined;
  const derivedOnDemandUsed =
    onDemandUsed ?? (used !== undefined && monthlyLimit !== undefined ? Math.max(0, used - monthlyLimit) : undefined);

  return {
    periodType: hasCredit ? (detectedPeriodType === "unknown" ? "weekly" : detectedPeriodType) : "monthly",
    usagePercent: hasCredit ? (creditUsagePercent ?? (period ? 0 : monthlyPercent)) : monthlyPercent,
    start: periodStart,
    end: periodEnd,
    productWindows,
    monthlyLimit,
    used,
    onDemandCap,
    onDemandUsed: derivedOnDemandUsed,
    prepaidBalance,
  };
}

/**
 * Parse and merge Grok/xAI `/v1/billing?format=credits` and `/v1/billing` responses (CLIProxyAPI v8.0.52 `dy`/`fy`
 * and `extensions/xai/usage.ts`).
 */
export function parseXaiBillingPayloads(
  creditsPayload: unknown,
  billingPayload: unknown,
): {
  parsed: boolean;
  windows: UsageWindow[];
  extraUsage?: ProviderUsageExtraUsage;
  balance?: ProviderUsageBalance;
} {
  const first = parseSingleXaiConfig(creditsPayload);
  const second = parseSingleXaiConfig(billingPayload);
  if (!first && !second) {
    return { parsed: false, windows: [] };
  }
  const primary = first && first.periodType !== "unknown" ? first : (second ?? first)!;
  const fallback = primary === first ? second : first;

  const usagePercent = primary.usagePercent ?? fallback?.usagePercent;
  const start = primary.start ?? fallback?.start;
  const end = primary.end ?? fallback?.end;
  const periodType = primary.periodType !== "unknown" ? primary.periodType : (fallback?.periodType ?? "unknown");
  const productWindows = primary.productWindows.length > 0 ? primary.productWindows : (fallback?.productWindows ?? []);
  const onDemandCap = primary.onDemandCap ?? fallback?.onDemandCap;
  const onDemandUsed = primary.onDemandUsed ?? fallback?.onDemandUsed;
  const prepaidBalance = primary.prepaidBalance ?? fallback?.prepaidBalance;

  const windows: UsageWindow[] = [];
  if (usagePercent !== undefined) {
    windows.push({
      label: xaiAllowanceLabel(periodType, start, end),
      usedPercent: clampPercent(usagePercent),
      ...(end !== undefined ? { resetAt: end } : {}),
    });
  }
  for (const productWindow of productWindows) {
    windows.push(productWindow);
  }

  let extraUsage: ProviderUsageExtraUsage | undefined;
  if (onDemandCap !== undefined) {
    const usedVal = Math.max(0, onDemandUsed ?? 0);
    const enabled = onDemandCap > 0;
    const spendLimitReached = enabled && usedVal >= onDemandCap;
    extraUsage = {
      enabled,
      canServe: enabled && !spendLimitReached,
      spendLimitReached,
      ...(enabled ? { usedPercent: clampPercent((usedVal / onDemandCap) * 100) } : {}),
      monthlyLimit: onDemandCap,
      usedCredits: usedVal,
      currency: "USD",
      decimalPlaces: 2,
    };
  }

  const balance: ProviderUsageBalance | undefined =
    prepaidBalance !== undefined && prepaidBalance !== 0
      ? { label: "Prepaid balance", amount: prepaidBalance.toFixed(2), currency: "USD" }
      : undefined;

  return {
    parsed: true,
    windows,
    ...(extraUsage ? { extraUsage } : {}),
    ...(balance ? { balance } : {}),
  };
}

async function hydrateTransientHintsOnce(params: {
  root: URL;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  now: number;
  heldUntil?: () => number | undefined;
}): Promise<{ rejected?: ProviderUsageSnapshot }> {
  const res = await requestCliProxyManagement({
    root: params.root,
    route: "credentials",
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
  });
  if (res.status === 401 || res.status === 403) {
    return {
      rejected: managementKeyRejectedFields(
        res.status,
        (await res.text().catch(() => "")).slice(0, 400),
        params.now,
        params.heldUntil?.(),
      ),
    };
  }
  if (res.ok) {
    const payload = (await res.json().catch(() => null)) as unknown;
    recordTransientRouterAccountHints(params.root, payload, params.now);
  }
  return {};
}

async function readAntigravityAccountUsage(params: {
  provider: string;
  root: URL;
  managementKey: string;
  routerAccount: CliProxyVendorUsageAccount;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  now: number;
  heldUntil?: () => number | undefined;
}): Promise<ProviderUsageSnapshot> {
  let hints = lookupTransientRouterAccountHints(params.root, params.routerAccount.ref);
  let projectId = hints?.antigravityProjectId;
  let tierPlan: string | undefined;
  let loadCodeAssistCalled = false;

  if (!projectId) {
    const hydrated = await hydrateTransientHintsOnce(params);
    if (hydrated.rejected) {
      return hydrated.rejected;
    }
    hints = lookupTransientRouterAccountHints(params.root, params.routerAccount.ref);
    projectId = hints?.antigravityProjectId;
  }

  const fetchLoadCodeAssist = async (): Promise<{ rejected?: ProviderUsageSnapshot }> => {
    if (loadCodeAssistCalled) {
      return {};
    }
    loadCodeAssistCalled = true;
    const res = await callVendorTarget({
      root: params.root,
      vendor: "antigravityLoadCodeAssist",
      authIndex: params.routerAccount.ref,
      managementKey: params.managementKey,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now: params.now,
      heldUntil: params.heldUntil,
    });
    if (res.kind === "outer-rejected") {
      return { rejected: res.snapshot };
    }
    if (res.kind === "ok" && res.jsonValid) {
      const parsed = parseAntigravityLoadCodeAssist(res.json);
      tierPlan = parsed.plan;
      if (!projectId && parsed.projectId) {
        projectId = parsed.projectId;
        cacheTransientAntigravityProjectId(params.root, params.routerAccount.ref, parsed.projectId);
      }
    }
    return {};
  };

  if (!projectId) {
    const tierResult = await fetchLoadCodeAssist();
    if (tierResult.rejected) {
      return tierResult.rejected;
    }
  }

  if (!projectId) {
    return buildForgivingRouterFallbackSnapshot({
      fallback: hints?.routerAccountFallback,
      plan: tierPlan ?? params.routerAccount.plan,
      now: params.now,
    });
  }

  let parsedWindows: UsageWindow[] | undefined;
  let lastFailure: ProviderUsageSnapshot | undefined;

  for (const target of ANTIGRAVITY_QUOTA_TARGETS) {
    const res = await callVendorTarget({
      root: params.root,
      vendor: target,
      authIndex: params.routerAccount.ref,
      managementKey: params.managementKey,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now: params.now,
      heldUntil: params.heldUntil,
      projectId,
    });
    if (res.kind === "outer-rejected" || res.kind === "inner-401" || res.kind === "inner-429") {
      return res.snapshot;
    }
    if (res.kind === "ok" && res.jsonValid && isRecord(res.json) && Array.isArray(res.json.groups)) {
      parsedWindows = parseCliProxyQuotaFetch(res.json);
      break;
    }
    if (res.kind === "outer-error" || res.kind === "inner-error") {
      lastFailure = res.snapshot;
    } else {
      lastFailure = buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Unsupported response shape");
    }
  }

  if (!parsedWindows) {
    return lastFailure ?? buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Unsupported response shape");
  }

  const tierResult = await fetchLoadCodeAssist();
  if (tierResult.rejected) {
    return tierResult.rejected;
  }

  const settled = settlePassedWindows(parsedWindows, params.now);
  const { windows: finalWindows, blocked } = applyBlockingMarks(settled, undefined);
  const plan = tierPlan ?? params.routerAccount.plan;

  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: finalWindows,
    status: blocked ? "blocked" : "active",
    ...(plan ? { plan } : {}),
    ...(tierPlan ? { planObservedAt: params.now } : {}),
  };
}

async function readKimiAccountUsage(params: {
  root: URL;
  managementKey: string;
  routerAccount: CliProxyVendorUsageAccount;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  now: number;
  heldUntil?: () => number | undefined;
}): Promise<ProviderUsageSnapshot> {
  const hints = lookupTransientRouterAccountHints(params.root, params.routerAccount.ref);
  const targets: readonly CliProxyVendorUsageTarget[] =
    hints?.kimiDomain === "ai" ? ["kimiAi"] : hints?.kimiDomain === "com" ? ["kimiCom"] : ["kimiCom", "kimiAi"];

  let succeededTarget: CliProxyVendorUsageTarget | undefined;
  let succeededResult: Extract<VendorCallResult, { kind: "ok" }> | undefined;
  let lastFailure: ProviderUsageSnapshot | undefined;

  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    const hasNext = index + 1 < targets.length;
    const res = await callVendorTarget({
      root: params.root,
      vendor: target,
      authIndex: params.routerAccount.ref,
      managementKey: params.managementKey,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now: params.now,
      heldUntil: params.heldUntil,
    });
    if (res.kind === "outer-rejected" || res.kind === "inner-429" || res.kind === "inner-401") {
      return res.snapshot;
    }
    if (res.kind === "ok") {
      succeededTarget = target;
      succeededResult = res;
      break;
    }
    if (res.kind === "inner-error") {
      lastFailure = res.snapshot;
      if (hasNext && res.status === 404) {
        continue;
      }
      return res.snapshot;
    }
    if (res.kind === "outer-error") {
      return res.snapshot;
    }
    lastFailure = buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Unsupported response shape");
    if (!hasNext) {
      return lastFailure;
    }
  }

  if (!succeededResult || !succeededTarget) {
    return (
      lastFailure ?? buildForgivingRouterFallbackSnapshot({ fallback: hints?.routerAccountFallback, now: params.now })
    );
  }

  let plan = params.routerAccount.plan;
  let planObservedAt: number | undefined;
  const meTarget: CliProxyVendorUsageTarget = succeededTarget === "kimiAi" ? "kimiAiMe" : "kimiComMe";
  const meRes = await callVendorTarget({
    root: params.root,
    vendor: meTarget,
    authIndex: params.routerAccount.ref,
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
    now: params.now,
    heldUntil: params.heldUntil,
  });
  if (meRes.kind === "outer-rejected") {
    return meRes.snapshot;
  }
  if (meRes.kind === "ok" && meRes.jsonValid) {
    const observedPlan = parseKimiMePlan(meRes.json);
    if (observedPlan) {
      plan = observedPlan;
      planObservedAt = params.now;
    }
  }

  if (!succeededResult.jsonValid) {
    // Forgiving fallback: an unexpected 200 body shows router signals, never an error tile.
    return buildForgivingRouterFallbackSnapshot({
      fallback: hints?.routerAccountFallback,
      plan,
      now: params.now,
    });
  }

  const parsed = parseKimiUsagePayload(succeededResult.json, params.now);
  if (parsed.windows.length === 0 && !parsed.balance) {
    return buildForgivingRouterFallbackSnapshot({
      fallback: hints?.routerAccountFallback,
      plan,
      now: params.now,
    });
  }

  const settled = settlePassedWindows(parsed.windows, params.now);
  const { windows: finalWindows, blocked } = applyBlockingMarks(settled, undefined);

  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: finalWindows,
    status: blocked ? "blocked" : "active",
    ...(plan ? { plan } : {}),
    ...(planObservedAt !== undefined ? { planObservedAt } : {}),
    ...(parsed.balance ? { balance: parsed.balance } : {}),
  };
}

function pickFirstStringField(record: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(record)) {
    return undefined;
  }
  for (const key of keys) {
    const value = text(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

async function readXaiAccountUsage(params: {
  root: URL;
  managementKey: string;
  routerAccount: CliProxyVendorUsageAccount;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  now: number;
  heldUntil?: () => number | undefined;
}): Promise<ProviderUsageSnapshot> {
  const hints = lookupTransientRouterAccountHints(params.root, params.routerAccount.ref);
  const userId = hints?.xaiUserId;

  const creditsRes = await callVendorTarget({
    root: params.root,
    vendor: "xaiBillingCredits",
    authIndex: params.routerAccount.ref,
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
    now: params.now,
    heldUntil: params.heldUntil,
    ...(userId ? { userId } : {}),
  });
  if (creditsRes.kind === "outer-rejected" || creditsRes.kind === "inner-429") {
    return creditsRes.snapshot;
  }

  const billingRes: VendorCallResult | undefined =
    creditsRes.kind === "inner-401"
      ? undefined
      : await callVendorTarget({
          root: params.root,
          vendor: "xaiBilling",
          authIndex: params.routerAccount.ref,
          managementKey: params.managementKey,
          fetchFn: params.fetchFn,
          signal: params.signal,
          now: params.now,
          heldUntil: params.heldUntil,
          ...(userId ? { userId } : {}),
        });
  if (billingRes && (billingRes.kind === "outer-rejected" || billingRes.kind === "inner-429")) {
    return billingRes.snapshot;
  }

  const parsed = parseXaiBillingPayloads(
    creditsRes.kind === "ok" && creditsRes.jsonValid ? creditsRes.json : undefined,
    billingRes?.kind === "ok" && billingRes.jsonValid ? billingRes.json : undefined,
  );

  if (parsed.parsed && (parsed.windows.length > 0 || parsed.balance || parsed.extraUsage)) {
    let plan = params.routerAccount.plan;
    const userRes = await callVendorTarget({
      root: params.root,
      vendor: "xaiUser",
      authIndex: params.routerAccount.ref,
      managementKey: params.managementKey,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now: params.now,
      heldUntil: params.heldUntil,
    });
    if (userRes.kind === "outer-rejected") {
      return userRes.snapshot;
    }
    const settingsRes = await callVendorTarget({
      root: params.root,
      vendor: "xaiSettings",
      authIndex: params.routerAccount.ref,
      managementKey: params.managementKey,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now: params.now,
      heldUntil: params.heldUntil,
    });
    if (settingsRes.kind === "outer-rejected") {
      return settingsRes.snapshot;
    }
    const displayTier =
      settingsRes.kind === "ok" && settingsRes.jsonValid
        ? pickFirstStringField(settingsRes.json, ["subscription_tier_display", "subscriptionTierDisplay"])
        : undefined;
    const rawTier =
      userRes.kind === "ok" && userRes.jsonValid
        ? pickFirstStringField(userRes.json, ["subscriptionTier", "subscription_tier"])
        : undefined;
    const observedPlan = displayTier ?? rawTier;
    plan = observedPlan ?? plan;

    const settled = settlePassedWindows(parsed.windows, params.now);
    const { windows: finalWindows, blocked } = applyBlockingMarks(settled, parsed.extraUsage);

    return {
      provider: CLIPROXY_PROVIDER_ID,
      displayName: CLIPROXY_USAGE_LABEL,
      windows: finalWindows,
      status: blocked ? "blocked" : "active",
      ...(plan ? { plan } : {}),
      ...(observedPlan ? { planObservedAt: params.now } : {}),
      ...(parsed.extraUsage ? { extraUsage: parsed.extraUsage } : {}),
      ...(parsed.balance ? { balance: parsed.balance } : {}),
    };
  }

  // If either Grok billing endpoint answered 2xx with an unrecognised/empty shape, fall back cleanly to the router's
  // own signals rather than surfacing an error tile.
  if (creditsRes.kind === "ok" || billingRes?.kind === "ok") {
    return buildForgivingRouterFallbackSnapshot({
      fallback: hints?.routerAccountFallback,
      plan: params.routerAccount.plan,
      now: params.now,
    });
  }

  // Read-only paid API-mode fallback (`GET https://api.x.ai/v1/me` only; NEVER `POST /v1/chat/completions`).
  const meRes = await callVendorTarget({
    root: params.root,
    vendor: "xaiMe",
    authIndex: params.routerAccount.ref,
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
    now: params.now,
    heldUntil: params.heldUntil,
  });
  if (meRes.kind === "outer-rejected" || meRes.kind === "inner-429") {
    return meRes.snapshot;
  }
  if (meRes.kind === "ok") {
    return buildForgivingRouterFallbackSnapshot({
      fallback: hints?.routerAccountFallback,
      plan: params.routerAccount.plan,
      now: params.now,
    });
  }
  if (
    creditsRes.kind === "inner-401" &&
    (!billingRes || billingRes.kind === "inner-401") &&
    meRes.kind === "inner-401"
  ) {
    return signedOutAccountSnapshot(params.now);
  }
  if (creditsRes.kind === "inner-error" || creditsRes.kind === "outer-error") {
    return creditsRes.snapshot;
  }
  if (billingRes && (billingRes.kind === "inner-error" || billingRes.kind === "outer-error")) {
    return billingRes.snapshot;
  }
  if (meRes.kind === "inner-401" || meRes.kind === "inner-error" || meRes.kind === "outer-error") {
    return meRes.snapshot;
  }
  return buildForgivingRouterFallbackSnapshot({
    fallback: hints?.routerAccountFallback,
    plan: params.routerAccount.plan,
    now: params.now,
  });
}

/** A ChatGPT account's resets one by one, read only when its usage counts some. Any failure keeps the count alone. */
async function readCodexLimitResets(
  counted: ProviderLimitResets,
  params: {
    call: Omit<Parameters<typeof callVendorTarget>[0], "vendor">;
    windows: readonly UsageWindow[];
    remainingMs: number;
  },
): Promise<ProviderLimitResets | undefined> {
  const { call, windows, remainingMs } = params;
  if (remainingMs < MIN_CODEX_RESET_DETAILS_REMAINING_MS || call.signal.aborted) {
    return counted;
  }
  try {
    const res = await withTimeout(
      async (signal) => await callVendorTarget({ ...call, vendor: "codexResetCredits", signal }),
      {
        timeoutMs: Math.min(CODEX_RESET_DETAILS_TIMEOUT_MS, Math.floor(remainingMs / 2)),
        signal: call.signal,
        label: "Codex limit resets",
      },
    );
    return res.kind === "ok" && res.jsonValid
      ? addCodexResetDetails(counted, res.json, { windows, now: call.now })
      : counted;
  } catch {
    return counted;
  }
}

async function readVendorAccountUsage(params: {
  provider: string;
  routerRoot: string | undefined;
  managementKey: string;
  routerAccount: CliProxyVendorUsageAccount;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  timeoutMs: number;
  now: () => number;
  heldUntil?: () => number | undefined;
  forcePlanRefresh?: boolean;
}): Promise<ProviderUsageSnapshot> {
  const wallStartMs = Date.now();
  const now = params.now();
  const root = resolveCliProxyManagementRoot(params.routerRoot);
  if (!root) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Router address refused for the management key");
  }
  if (params.routerAccount.type === "antigravity") {
    return await readAntigravityAccountUsage({
      provider: params.provider,
      root,
      managementKey: params.managementKey,
      routerAccount: params.routerAccount,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now,
      heldUntil: params.heldUntil,
    });
  }
  if (params.routerAccount.type === "kimi") {
    return await readKimiAccountUsage({
      root,
      managementKey: params.managementKey,
      routerAccount: params.routerAccount,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now,
      heldUntil: params.heldUntil,
    });
  }
  if (params.routerAccount.type === "xai") {
    return await readXaiAccountUsage({
      root,
      managementKey: params.managementKey,
      routerAccount: params.routerAccount,
      fetchFn: params.fetchFn,
      signal: params.signal,
      now,
      heldUntil: params.heldUntil,
    });
  }

  const codexAccountId =
    params.routerAccount.type === "codex"
      ? lookupTransientRouterAccountHints(root, params.routerAccount.ref)?.codexAccountId
      : undefined;
  const call = {
    root,
    authIndex: params.routerAccount.ref,
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
    now,
    heldUntil: params.heldUntil,
    ...(codexAccountId ? { accountId: codexAccountId } : {}),
  };
  const res = await callVendorTarget({ ...call, vendor: params.routerAccount.type });
  if (
    res.kind === "outer-rejected" ||
    res.kind === "outer-error" ||
    res.kind === "inner-401" ||
    res.kind === "inner-429" ||
    res.kind === "inner-error"
  ) {
    return res.snapshot;
  }
  if (res.kind === "bad-envelope" || !res.jsonValid) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Unsupported response shape");
  }

  let windows: UsageWindow[];
  let extraUsage: ProviderUsageExtraUsage | undefined;
  let limitsReached: ProviderUsageLimitReached[] | undefined;
  let limitResets: ProviderLimitResets | undefined;
  let plan: string | undefined;
  let planObservedAt: number | undefined;

  if (params.routerAccount.type === "claude") {
    const parsed = parseClaudeUsagePayload(res.json);
    windows = parsed.windows;
    extraUsage = parsed.extraUsage;
    const cached = lookupTransientClaudePlan(root, params.routerAccount.ref, now);
    const usageShowsResetOrChange = Boolean(
      cached &&
      didUsageShowResetOrTierChange(
        {
          windows: cached.lastWindows,
          ...(cached.lastExtraUsageEnabled !== undefined
            ? { extraUsage: { enabled: cached.lastExtraUsageEnabled } }
            : {}),
        },
        { windows, extraUsage },
      ),
    );
    if (cached && !params.forcePlanRefresh && !usageShowsResetOrChange) {
      updateTransientClaudePlanObservation(root, params.routerAccount.ref, {
        windows,
        ...(extraUsage !== undefined ? { extraUsageEnabled: extraUsage.enabled } : {}),
      });
      plan = cached.plan ?? params.routerAccount.plan;
      planObservedAt = cached.plan !== undefined ? cached.at : undefined;
    } else {
      const remainingMs = params.timeoutMs - (Date.now() - wallStartMs);
      if (remainingMs >= MIN_CLAUDE_PROFILE_REMAINING_MS && !params.signal.aborted) {
        const profileBudgetMs = Math.min(CLIPROXY_CLAUDE_PROFILE_TIMEOUT_MS, Math.max(1, Math.floor(remainingMs / 2)));
        const profileSignal = AbortSignal.any([params.signal, AbortSignal.timeout(profileBudgetMs)]);
        let parsedPlan: string | undefined;
        let parsedProfile: RouterAccountProfileData | undefined;
        let cacheOutcome = true;
        try {
          const profileRes = await callVendorTarget({
            root,
            vendor: "claudeProfile",
            authIndex: params.routerAccount.ref,
            managementKey: params.managementKey,
            fetchFn: params.fetchFn,
            signal: profileSignal,
            now,
            heldUntil: params.heldUntil,
          });
          if (profileRes.kind === "outer-rejected") {
            return profileRes.snapshot;
          }
          if (profileRes.kind === "ok" && profileRes.jsonValid) {
            parsedPlan = parseClaudeProfilePlan(profileRes.json);
            parsedProfile = parseClaudeProfile(profileRes.json, now);
          }
        } catch (error) {
          if (params.signal.aborted) {
            cacheOutcome = false;
            throw error;
          }
          // Best-effort tier enrichment: own short timeout or transient error keeps valid usage windows.
        }
        const observation = {
          windows,
          ...(extraUsage !== undefined ? { extraUsageEnabled: extraUsage.enabled } : {}),
        };
        if (parsedPlan) {
          if (cacheOutcome) {
            cacheTransientClaudePlan(root, params.routerAccount.ref, parsedPlan, now, parsedProfile, observation);
          }
          plan = parsedPlan;
          planObservedAt = now;
        } else if (cached?.plan) {
          // A transient profile read failure during a reset/forced refresh must not erase the last-good tier.
          updateTransientClaudePlanObservation(root, params.routerAccount.ref, observation);
          plan = cached.plan;
          planObservedAt = cached.at;
        } else {
          if (cacheOutcome) {
            cacheTransientClaudePlan(root, params.routerAccount.ref, undefined, now, parsedProfile, observation);
          }
          plan = params.routerAccount.plan;
        }
      } else {
        plan = cached?.plan ?? params.routerAccount.plan;
        planObservedAt = cached?.plan !== undefined ? cached.at : undefined;
      }
    }
  } else {
    const parsed = parseCodexUsagePayload(res.json, now);
    windows = parsed.windows;
    plan = parsed.plan;
    if (plan) {
      planObservedAt = now;
    }
    extraUsage = parsed.extraUsage;
    limitsReached = parsed.limitsReached;
    limitResets = parsed.limitResets
      ? await readCodexLimitResets(parsed.limitResets, {
          call,
          windows,
          remainingMs: params.timeoutMs - (Date.now() - wallStartMs),
        })
      : undefined;
  }

  const settled = settlePassedWindows(windows, now);
  const { windows: finalWindows, blocked } = applyBlockingMarks(settled, extraUsage);

  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: finalWindows,
    status: blocked ? "blocked" : "active",
    ...(plan ? { plan } : {}),
    ...(planObservedAt !== undefined ? { planObservedAt } : {}),
    ...(extraUsage ? { extraUsage } : {}),
    ...(limitsReached && limitsReached.length > 0 ? { limitsReached } : {}),
    ...(limitResets ? { limitResets } : {}),
  };
}

/**
 * Router-observed usage/status snapshot for `accountKind: "api"` virtual accounts (and unmapped
 * router accounts) that must NEVER hit vendor OAuth quota endpoints (`/v8/management/requests/api-call`).
 */
export async function fetchCliProxyRouterObservedAccountUsageSnapshot(ctx: {
  ref: string;
  plan?: string;
  token: string;
  routerRoot?: string;
  routerManagementHeldUntil?: () => number | undefined;
  timeoutMs: number;
  fetchFn: typeof fetch;
  now?: () => number;
}): Promise<ProviderUsageSnapshot> {
  const nowFn = ctx.now ?? Date.now;
  const now = nowFn();
  const root = resolveCliProxyManagementRoot(ctx.routerRoot);
  if (!root) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Router address refused for the management key");
  }
  try {
    return await withTimeout(
      async (signal) => {
        let hints = lookupTransientRouterAccountHints(root, ctx.ref);
        if (!hints?.routerAccountFallback && ctx.token.trim()) {
          const hydrated = await hydrateTransientHintsOnce({
            root,
            managementKey: ctx.token,
            fetchFn: ctx.fetchFn,
            signal,
            now,
            heldUntil: ctx.routerManagementHeldUntil,
          });
          if (hydrated.rejected) {
            return hydrated.rejected;
          }
          hints = lookupTransientRouterAccountHints(root, ctx.ref);
        }
        return buildForgivingRouterFallbackSnapshot({
          fallback: hints?.routerAccountFallback,
          plan: ctx.plan,
          now,
        });
      },
      { timeoutMs: ctx.timeoutMs, label: "CLIProxyAPI router-observed account usage" },
    );
  } catch (error) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, error instanceof Error ? error.message : String(error));
  }
}

/** Per-account `fetchUsageSnapshot` handler for a derived sign-in account behind CLIProxyAPI. */
export async function fetchCliProxyAccountUsageSnapshot(ctx: {
  provider?: string;
  token: string;
  routerRoot?: string;
  routerAccount: CliProxyVendorUsageAccount;
  routerManagementHeldUntil?: () => number | undefined;
  timeoutMs: number;
  fetchFn: typeof fetch;
  now?: () => number;
  forcePlanRefresh?: boolean;
}): Promise<ProviderUsageSnapshot> {
  try {
    return await withTimeout(
      (signal) =>
        readVendorAccountUsage({
          provider: ctx.provider?.trim() || CLIPROXY_PROVIDER_ID,
          routerRoot: ctx.routerRoot,
          managementKey: ctx.token,
          routerAccount: ctx.routerAccount,
          fetchFn: ctx.fetchFn,
          signal,
          timeoutMs: ctx.timeoutMs,
          now: ctx.now ?? Date.now,
          heldUntil: ctx.routerManagementHeldUntil,
          ...(ctx.forcePlanRefresh ? { forcePlanRefresh: true } : {}),
        }),
      { timeoutMs: ctx.timeoutMs, label: "CLIProxyAPI account usage" },
    );
  } catch (error) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, error instanceof Error ? error.message : String(error));
  }
}
