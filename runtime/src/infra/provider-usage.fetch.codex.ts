import { buildUsageHttpErrorSnapshot } from "./provider-usage.fetch.shared.js";
import { clampPercent, PROVIDER_LABELS } from "./provider-usage.shared.js";
import type { ProviderUsageLimitReached, ProviderUsageSnapshot, UsageWindow } from "./provider-usage.types.js";
import { withTimeout } from "./timeout.js";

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

type CodexUsageResponse = {
  rate_limit?: CodexRateLimit | null;
  code_review_rate_limit?: CodexRateLimit | null;
  additional_rate_limits?: Array<{
    limit_name?: string;
    rate_limit?: CodexRateLimit | null;
  }> | null;
  plan_type?: string;
  credits?: { balance?: number | string | null };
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

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The window's reset in epoch ms: `reset_at`, else `reset_after_seconds` from now. */
function resolveResetAt(window: CodexUsageWindow, now: number): number | undefined {
  const resetAt = finite(window.reset_at);
  if (resetAt !== undefined && resetAt > 0) {
    return resetAt * 1000;
  }
  const after = finite(window.reset_after_seconds);
  return after !== undefined && after >= 0 ? now + after * 1000 : undefined;
}

function appendRateLimitWindows(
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

  if (primary && finite(primary.used_percent) !== undefined) {
    const windowHours = Math.round((primary.limit_window_seconds || 10_800) / 3600);
    windows.push({
      label: prefixWindowLabel(prefix, resolvePrimaryWindowLabel(windowHours)),
      usedPercent: clampPercent(primary.used_percent as number),
      resetAt: resolveResetAt(primary, now),
      ...(prefix ? { accountWide: false } : {}),
    });
  }

  if (secondary && finite(secondary.used_percent) !== undefined) {
    const windowHours = Math.round((secondary.limit_window_seconds || 86_400) / 3600);
    const label = resolveSecondaryWindowLabel({
      windowHours,
      primaryResetAt: primary?.reset_at,
      secondaryResetAt: secondary.reset_at,
    });
    windows.push({
      label: prefixWindowLabel(prefix, label),
      usedPercent: clampPercent(secondary.used_percent as number),
      resetAt: resolveResetAt(secondary, now),
      ...(prefix ? { accountWide: false } : {}),
    });
  }

  if (rateLimit.limit_reached === true) {
    // The window at its limit is the most used one (a reading can sit at 99.x% while Codex says it is reached);
    // when two read the same, the later reset is when the limit lifts.
    const own = windows.slice(first);
    const top = Math.max(...own.map((window) => window.usedPercent));
    const resets = own
      .filter((window) => window.usedPercent === top && window.resetAt !== undefined)
      .map((window) => window.resetAt as number);
    limitsReached.push({
      label: prefix ?? PROVIDER_LABELS["openai-codex"],
      ...(resets.length > 0 ? { resetAt: Math.max(...resets) } : {}),
    });
  }
}

export async function fetchCodexUsage(
  token: string,
  accountId: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  // The deadline covers reading the reply, not only its headers.
  return await withTimeout((signal) => readCodexUsage(token, accountId, fetchFn, signal), {
    timeoutMs,
    label: "Codex usage",
  });
}

async function readCodexUsage(
  token: string,
  accountId: string | undefined,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<ProviderUsageSnapshot> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "CodexBar",
    Accept: "application/json",
  };
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId;
  }

  const res = await fetchFn("https://chatgpt.com/backend-api/wham/usage", { method: "GET", headers, signal });

  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: "openai-codex",
      status: res.status,
      tokenExpiredStatuses: [401, 403],
      response: res,
    });
  }

  const data = (await res.json()) as CodexUsageResponse;
  const windows: UsageWindow[] = [];
  const limitsReached: ProviderUsageLimitReached[] = [];
  const now = Date.now();

  appendRateLimitWindows(windows, limitsReached, data.rate_limit, now);
  appendRateLimitWindows(windows, limitsReached, data.code_review_rate_limit, now, "Code review");
  for (const additional of data.additional_rate_limits ?? []) {
    const name = additional.limit_name?.trim();
    if (name && !isUnsupportedAdditionalRateLimit(name)) {
      appendRateLimitWindows(windows, limitsReached, additional.rate_limit, now, name);
    }
  }

  let plan = data.plan_type;
  if (data.credits?.balance !== undefined && data.credits.balance !== null) {
    const balance =
      typeof data.credits.balance === "number" ? data.credits.balance : parseFloat(data.credits.balance) || 0;
    plan = plan ? `${plan} ($${balance.toFixed(2)})` : `$${balance.toFixed(2)}`;
  }

  return {
    provider: "openai-codex",
    displayName: PROVIDER_LABELS["openai-codex"],
    windows,
    plan,
    ...(limitsReached.length > 0 ? { limitsReached } : {}),
  };
}
