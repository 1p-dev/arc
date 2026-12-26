import { parseCodexLimitResetCount } from "./provider-usage.limit-resets.js";
import { clampPercent, PROVIDER_LABELS } from "./provider-usage.shared.js";
import type {
  ProviderLimitResets,
  ProviderUsageExtraUsage,
  ProviderUsageLimitReached,
  UsageWindow,
} from "./provider-usage.types.js";

/**
 * Pure vendor usage payload parsers shared by direct provider extensions (`extensions/anthropic`,
 * `extensions/openai`) and router-proxied account reads (`extensions/cliproxy`). Leaf-only with no
 * network, env, or web-session fallback so all three callers parse the exact same vendor payloads.
 */

export type ParsedClaudeUsagePayload = {
  windows: UsageWindow[];
  extraUsage?: ProviderUsageExtraUsage;
};

export type ParsedCodexUsagePayload = {
  windows: UsageWindow[];
  plan?: string;
  extraUsage?: ProviderUsageExtraUsage;
  limitsReached?: ProviderUsageLimitReached[];
  /** Only the count: the list is a second read (`addCodexResetDetails`). */
  limitResets?: ProviderLimitResets;
};

type ClaudeUsageWindowResponse = { utilization?: number; resets_at?: string | number };

type ClaudeScopedUsageLimit = {
  kind?: string;
  scope?: { model?: { display_name?: string } };
  percent?: number;
  resets_at?: string | number;
};

/**
 * The `extra_usage` block. The endpoint is undocumented and the enabled shape is
 * reconstructed from a community fixture, so every field is read as `unknown`
 * and narrowed: an unexpected type must read as "not serving", never throw.
 */
type ClaudeExtraUsageResponse = {
  is_enabled?: unknown;
  monthly_limit?: unknown;
  used_credits?: unknown;
  utilization?: unknown;
  currency?: unknown;
  decimal_places?: unknown;
  disabled_reason?: unknown;
  user_disabled?: unknown;
  spend_limit_reached?: unknown;
};

type ClaudeUsageResponse = {
  five_hour?: ClaudeUsageWindowResponse;
  seven_day?: ClaudeUsageWindowResponse;
  limits?: ClaudeScopedUsageLimit[];
  extra_usage?: unknown;
};

/** Utilisation that counts as spent. Mirrors the cooldown meter's FULL_UTILIZATION. */
const EXTRA_USAGE_FULL_UTILIZATION = 100;
/** Fraction digits the provider uses for the extra-usage currency. Two when unstated. */
const DEFAULT_EXTRA_USAGE_DECIMAL_PLACES = 2;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
}

function parseClaudeResetAt(value: string | number | undefined): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return undefined;
    }
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (!value) {
    return undefined;
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeModelWindowLabel(label: string): string {
  const normalized = label.trim();
  return /^fable(?:\s+5)?$/i.test(normalized) ? "Fable 5" : normalized;
}

function legacyModelWindowLabel(key: string): string {
  const label = key
    .slice("seven_day_".length)
    .split("_")
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
  return normalizeModelWindowLabel(label);
}

function pushModelWindow(
  windows: UsageWindow[],
  seenLabels: Set<string>,
  input: { label: string; usedPercent: number; resetAt?: number },
): void {
  const dedupeKey = input.label.toLocaleLowerCase();
  if (!input.label || seenLabels.has(dedupeKey)) {
    return;
  }
  seenLabels.add(dedupeKey);
  windows.push({
    label: input.label,
    usedPercent: clampPercent(input.usedPercent),
    accountWide: false,
    ...(input.resetAt !== undefined ? { resetAt: input.resetAt } : {}),
  });
}

/**
 * Credit amounts arrive in MINOR units (cents). Convert once, here, so nothing
 * downstream has to know: `decimal_places` when the provider states it, two
 * otherwise.
 */
function majorUnits(value: unknown, decimalPlaces: number | undefined): number | undefined {
  const minor = finiteNumber(value);
  if (minor === undefined) {
    return undefined;
  }
  return minor / 10 ** (decimalPlaces ?? DEFAULT_EXTRA_USAGE_DECIMAL_PLACES);
}

/**
 * Extra usage ("usage credits") keeps a subscription account serving after its
 * five-hour or weekly window reads 100%, so a maxed window alone is no longer
 * proof the account is blocked. `canServe` is the one derived fact the cooldown
 * reads, and it is deliberately conservative: every clause must hold.
 */
function buildClaudeExtraUsage(data: ClaudeUsageResponse): ProviderUsageExtraUsage | undefined {
  const block = data.extra_usage;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return undefined;
  }
  const raw = block as ClaudeExtraUsageResponse;
  // Unreported or non-boolean `is_enabled` stays unreported (`undefined`), never
  // normalised to `false`, so partial telemetry cannot erase an authoritative `On`.
  if (typeof raw.is_enabled !== "boolean") {
    return undefined;
  }
  const enabled = raw.is_enabled;
  const spendLimitReached = raw.spend_limit_reached === true;
  const disabledReason = nonEmptyString(raw.disabled_reason);
  const usedPercent = finiteNumber(raw.utilization);
  const canServe =
    enabled &&
    !spendLimitReached &&
    raw.user_disabled !== true &&
    disabledReason === undefined &&
    (usedPercent === undefined || usedPercent < EXTRA_USAGE_FULL_UTILIZATION);
  const rawDecimalPlaces = finiteNumber(raw.decimal_places);
  const decimalPlaces =
    rawDecimalPlaces !== undefined &&
    Number.isInteger(rawDecimalPlaces) &&
    rawDecimalPlaces >= 0 &&
    rawDecimalPlaces <= 6
      ? rawDecimalPlaces
      : undefined;
  const monthlyLimit = majorUnits(raw.monthly_limit, decimalPlaces);
  const usedCredits = majorUnits(raw.used_credits, decimalPlaces);
  const currency = nonEmptyString(raw.currency);
  return {
    enabled,
    canServe,
    spendLimitReached,
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(disabledReason !== undefined ? { disabledReason } : {}),
    ...(monthlyLimit !== undefined ? { monthlyLimit } : {}),
    ...(usedCredits !== undefined ? { usedCredits } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(decimalPlaces !== undefined ? { decimalPlaces } : {}),
  };
}

function buildClaudeUsageWindows(data: ClaudeUsageResponse): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const modelWindowLabels = new Set<string>();

  if (data.five_hour?.utilization !== undefined) {
    windows.push({
      label: "5h",
      usedPercent: clampPercent(data.five_hour.utilization),
      resetAt: parseClaudeResetAt(data.five_hour.resets_at),
    });
  }

  if (data.seven_day?.utilization !== undefined) {
    windows.push({
      label: "Week",
      usedPercent: clampPercent(data.seven_day.utilization),
      resetAt: parseClaudeResetAt(data.seven_day.resets_at),
    });
  }

  for (const scopedLimit of Array.isArray(data.limits) ? data.limits : []) {
    const label = normalizeModelWindowLabel(scopedLimit.scope?.model?.display_name ?? "");
    if (
      scopedLimit.kind !== "weekly_scoped" ||
      !label ||
      typeof scopedLimit.percent !== "number" ||
      !Number.isFinite(scopedLimit.percent)
    ) {
      continue;
    }
    pushModelWindow(windows, modelWindowLabels, {
      label,
      usedPercent: scopedLimit.percent,
      resetAt: parseClaudeResetAt(scopedLimit.resets_at),
    });
  }

  for (const [key, value] of Object.entries(data)) {
    const modelWindow = value as ClaudeUsageWindowResponse | undefined;
    if (!key.startsWith("seven_day_") || modelWindow?.utilization === undefined) {
      continue;
    }
    pushModelWindow(windows, modelWindowLabels, {
      label: legacyModelWindowLabel(key),
      usedPercent: modelWindow.utilization,
      resetAt: parseClaudeResetAt(modelWindow.resets_at),
    });
  }

  return windows;
}

/** Parse a Claude `/api/oauth/usage` (or claude.ai usage) JSON payload into windows and extra usage. */
export function parseClaudeUsagePayload(payload: unknown): ParsedClaudeUsagePayload {
  if (!isRecord(payload)) {
    return { windows: [] };
  }
  const data = payload as ClaudeUsageResponse;
  const windows = buildClaudeUsageWindows(data);
  const extraUsage = buildClaudeExtraUsage(data);
  return {
    windows,
    ...(extraUsage ? { extraUsage } : {}),
  };
}

type CodexUsageWindow = {
  limit_window_seconds?: number;
  used_percent?: number;
  reset_at?: number;
  /** Seconds until the reset, sent beside or instead of `reset_at`. */
  reset_after_seconds?: number;
};

type CodexRateLimit = {
  /** Older wham payload names. */
  primary_window?: CodexUsageWindow | null;
  secondary_window?: CodexUsageWindow | null;
  /** Current wham payload names. */
  primary?: CodexUsageWindow | null;
  secondary?: CodexUsageWindow | null;
  /** Codex's own verdict that this limit is used up (its `usage_limit_exceeded`). */
  limit_reached?: boolean;
};

type CodexCreditsResponse = {
  has_credits?: unknown;
  unlimited?: unknown;
  balance?: number | string | null;
  auto_reload?: unknown;
};

type CodexUsageResponse = {
  rate_limit?: CodexRateLimit | null;
  code_review_rate_limit?: CodexRateLimit | null;
  additional_rate_limits?: Array<{
    limit_name?: string;
    rate_limit?: CodexRateLimit | null;
  }> | null;
  plan_type?: string;
  credits?: CodexCreditsResponse | null;
  extra_usage?: unknown;
  rate_limit_reset_credits?: unknown;
};

const WEEKLY_RESET_GAP_SECONDS = 3 * 24 * 60 * 60;

function resolveSecondaryWindowLabel(params: {
  windowHours: number;
  secondaryResetAt?: number;
  primaryResetAt?: number;
}): string {
  if (params.windowHours >= 168) {
    return "Week";
  }
  if (params.windowHours < 24) {
    return `${params.windowHours}h`;
  }
  // Codex occasionally reports a 24h secondary window while exposing a
  // weekly reset cadence in reset timestamps. Prefer cadence in that case.
  if (
    typeof params.secondaryResetAt === "number" &&
    typeof params.primaryResetAt === "number" &&
    params.secondaryResetAt - params.primaryResetAt >= WEEKLY_RESET_GAP_SECONDS
  ) {
    return "Week";
  }
  return "Day";
}

function resolvePrimaryWindowLabel(windowHours: number): string {
  if (windowHours >= 168) {
    return "Week";
  }
  if (windowHours >= 24) {
    return "Day";
  }
  return `${windowHours}h`;
}

function prefixWindowLabel(prefix: string | undefined, label: string): string {
  return prefix ? `${prefix} · ${label}` : label;
}

function isUnsupportedAdditionalRateLimit(name: string): boolean {
  return /\bspark\b/i.test(name);
}

/** The window's reset in epoch ms: `reset_at`, else `reset_after_seconds` from now. */
function resolveCodexResetAt(window: CodexUsageWindow, now: number): number | undefined {
  const resetAt = finiteNumber(window.reset_at);
  if (resetAt !== undefined && resetAt > 0) {
    return resetAt * 1000;
  }
  const after = finiteNumber(window.reset_after_seconds);
  return after !== undefined && after >= 0 ? now + after * 1000 : undefined;
}

function appendCodexRateLimitWindows(
  windows: UsageWindow[],
  limitsReached: ProviderUsageLimitReached[],
  rateLimit: CodexRateLimit | null | undefined,
  now: number,
  prefix?: string,
): void {
  if (!rateLimit) {
    return;
  }
  const first = windows.length;
  // A window without a used share is not shown at 0%: that would be a figure Codex never gave.
  const primary = rateLimit.primary_window ?? rateLimit.primary;
  const secondary = rateLimit.secondary_window ?? rateLimit.secondary;

  if (primary && finiteNumber(primary.used_percent) !== undefined) {
    const windowHours = Math.round((primary.limit_window_seconds || 10_800) / 3600);
    windows.push({
      label: prefixWindowLabel(prefix, resolvePrimaryWindowLabel(windowHours)),
      usedPercent: clampPercent(primary.used_percent as number),
      resetAt: resolveCodexResetAt(primary, now),
      ...(prefix ? { accountWide: false } : {}),
    });
  }

  if (secondary && finiteNumber(secondary.used_percent) !== undefined) {
    const windowHours = Math.round((secondary.limit_window_seconds || 86_400) / 3600);
    const label = resolveSecondaryWindowLabel({
      windowHours,
      primaryResetAt: primary?.reset_at,
      secondaryResetAt: secondary.reset_at,
    });
    windows.push({
      label: prefixWindowLabel(prefix, label),
      usedPercent: clampPercent(secondary.used_percent as number),
      resetAt: resolveCodexResetAt(secondary, now),
      ...(prefix ? { accountWide: false } : {}),
    });
  }

  if (rateLimit.limit_reached === true) {
    // The window at its limit is the most used one (a reading can sit at 99.x% while Codex says it is reached);
    // when two read the same, the later reset is when the limit lifts.
    const own = windows.slice(first);
    const top = own.length > 0 ? Math.max(...own.map((window) => window.usedPercent)) : Number.NEGATIVE_INFINITY;
    const resets = own
      .filter((window) => window.usedPercent === top && window.resetAt !== undefined)
      .map((window) => window.resetAt as number);
    limitsReached.push({
      label: prefix ?? PROVIDER_LABELS["openai-codex"],
      ...(resets.length > 0 ? { resetAt: Math.max(...resets) } : {}),
    });
  }
}

function parseCodexCreditBalance(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Derive paid extra-usage state from Codex `/backend-api/wham/usage` credits/extra_usage fields (D-1204).
 * Returns undefined when the payload reports no credits/extra-usage signal so Arc never invents a false block.
 */
function buildCodexExtraUsage(data: CodexUsageResponse): ProviderUsageExtraUsage | undefined {
  if (isRecord(data.extra_usage) && typeof data.extra_usage.is_enabled === "boolean") {
    const enabled = data.extra_usage.is_enabled;
    const spendLimitReached = data.extra_usage.spend_limit_reached === true;
    const canServe = enabled && !spendLimitReached && data.extra_usage.user_disabled !== true;
    return { enabled, canServe, spendLimitReached };
  }
  const credits = data.credits;
  if (!isRecord(credits)) {
    return undefined;
  }
  const hasCreditsFlag = typeof credits.has_credits === "boolean" ? credits.has_credits : undefined;
  const unlimitedFlag = typeof credits.unlimited === "boolean" ? credits.unlimited : undefined;
  const autoReloadFlag = typeof credits.auto_reload === "boolean" ? credits.auto_reload : undefined;
  const balance = parseCodexCreditBalance(credits.balance);
  if (
    hasCreditsFlag === undefined &&
    unlimitedFlag === undefined &&
    autoReloadFlag === undefined &&
    balance === undefined
  ) {
    return undefined;
  }
  const enabled =
    hasCreditsFlag === true ||
    unlimitedFlag === true ||
    autoReloadFlag === true ||
    (balance !== undefined && balance > 0);
  const spendLimitReached = enabled && unlimitedFlag !== true && balance !== undefined && balance <= 0;
  const canServe = enabled && !spendLimitReached;
  return {
    enabled,
    canServe,
    spendLimitReached,
    ...(balance !== undefined ? { currency: "USD", decimalPlaces: 2 } : {}),
  };
}

/** Parse a Codex `/backend-api/wham/usage` JSON payload into windows, plan, extraUsage, limitsReached and reset count. */
export function parseCodexUsagePayload(payload: unknown, now = Date.now()): ParsedCodexUsagePayload {
  if (!isRecord(payload)) {
    return { windows: [] };
  }
  const data = payload as CodexUsageResponse;
  const windows: UsageWindow[] = [];
  const limitsReached: ProviderUsageLimitReached[] = [];

  appendCodexRateLimitWindows(windows, limitsReached, data.rate_limit, now);
  appendCodexRateLimitWindows(windows, limitsReached, data.code_review_rate_limit, now, "Code review");
  for (const additional of Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : []) {
    if (!isRecord(additional)) {
      continue;
    }
    const name = typeof additional.limit_name === "string" ? additional.limit_name.trim() : "";
    if (name && !isUnsupportedAdditionalRateLimit(name)) {
      appendCodexRateLimitWindows(windows, limitsReached, additional.rate_limit, now, name);
    }
  }

  let plan = typeof data.plan_type === "string" ? data.plan_type : undefined;
  if (data.credits?.balance !== undefined && data.credits.balance !== null) {
    const balance =
      typeof data.credits.balance === "number" ? data.credits.balance : parseFloat(data.credits.balance) || 0;
    plan = plan ? `${plan} ($${balance.toFixed(2)})` : `$${balance.toFixed(2)}`;
  }
  const extraUsage = buildCodexExtraUsage(data);
  const limitResets = parseCodexLimitResetCount(data.rate_limit_reset_credits, now);

  return {
    windows,
    ...(plan !== undefined ? { plan } : {}),
    ...(extraUsage ? { extraUsage } : {}),
    ...(limitsReached.length > 0 ? { limitsReached } : {}),
    ...(limitResets ? { limitResets } : {}),
  };
}
