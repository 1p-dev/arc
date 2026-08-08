import { buildUsageHttpErrorSnapshot, fetchJson } from "./provider-usage.fetch.shared.js";
import { clampPercent, PROVIDER_LABELS } from "./provider-usage.shared.js";
import type { ProviderUsageSnapshot, UsageWindow } from "./provider-usage.types.js";

type CodexUsageWindow = {
  limit_window_seconds?: number;
  used_percent?: number;
  reset_at?: number;
};

type CodexRateLimit = {
  /** Older wham payload names. */
  primary_window?: CodexUsageWindow | null;
  secondary_window?: CodexUsageWindow | null;
  /** Current wham payload names. */
  primary?: CodexUsageWindow | null;
  secondary?: CodexUsageWindow | null;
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

function appendRateLimitWindows(
  windows: UsageWindow[],
  rateLimit: CodexRateLimit | null | undefined,
  prefix?: string,
): void {
  if (!rateLimit) {
    return;
  }
  const primary = rateLimit.primary_window ?? rateLimit.primary;
  const secondary = rateLimit.secondary_window ?? rateLimit.secondary;

  if (primary) {
    const windowHours = Math.round((primary.limit_window_seconds || 10_800) / 3600);
    windows.push({
      label: prefixWindowLabel(prefix, resolvePrimaryWindowLabel(windowHours)),
      usedPercent: clampPercent(primary.used_percent || 0),
      resetAt: primary.reset_at ? primary.reset_at * 1000 : undefined,
      ...(prefix ? { accountWide: false } : {}),
    });
  }

  if (secondary) {
    const windowHours = Math.round((secondary.limit_window_seconds || 86_400) / 3600);
    const label = resolveSecondaryWindowLabel({
      windowHours,
      primaryResetAt: primary?.reset_at,
      secondaryResetAt: secondary.reset_at,
    });
    windows.push({
      label: prefixWindowLabel(prefix, label),
      usedPercent: clampPercent(secondary.used_percent || 0),
      resetAt: secondary.reset_at ? secondary.reset_at * 1000 : undefined,
      ...(prefix ? { accountWide: false } : {}),
    });
  }
}

export async function fetchCodexUsage(
  token: string,
  accountId: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "CodexBar",
    Accept: "application/json",
  };
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId;
  }

  const res = await fetchJson(
    "https://chatgpt.com/backend-api/wham/usage",
    { method: "GET", headers },
    timeoutMs,
    fetchFn,
  );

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

  appendRateLimitWindows(windows, data.rate_limit);
  appendRateLimitWindows(windows, data.code_review_rate_limit, "Code review");
  for (const additional of data.additional_rate_limits ?? []) {
    const name = additional.limit_name?.trim();
    if (name && !isUnsupportedAdditionalRateLimit(name)) {
      appendRateLimitWindows(windows, additional.rate_limit, name);
    }
  }

  let plan = data.plan_type;
  if (data.credits?.balance !== undefined && data.credits.balance !== null) {
    const balance =
      typeof data.credits.balance === "number"
        ? data.credits.balance
        : parseFloat(data.credits.balance) || 0;
    plan = plan ? `${plan} ($${balance.toFixed(2)})` : `$${balance.toFixed(2)}`;
  }

  return {
    provider: "openai-codex",
    displayName: PROVIDER_LABELS["openai-codex"],
    windows,
    plan,
  };
}
