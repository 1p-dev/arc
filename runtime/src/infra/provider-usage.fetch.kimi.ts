import { buildUsageErrorSnapshot, buildUsageHttpErrorSnapshot } from "./provider-usage.fetch.shared.js";
import { clampPercent, PROVIDER_LABELS } from "./provider-usage.shared.js";
import type { ProviderUsageBalance, ProviderUsageSnapshot, UsageWindow } from "./provider-usage.types.js";
import { withTimeout } from "./timeout.js";

// Kimi Code's two services (China, the default for a connection that names no
// host, and Overseas), each answering usage for its own accounts only.
const KIMI_CODE_USAGE_URLS: Readonly<Record<string, string>> = {
  "https://api.kimi.com": "https://api.kimi.com/coding/v1/usages",
  "https://api.kimi.ai": "https://api.kimi.ai/coding/v1/usages",
};
const FIXED_POINT_CENTS = 1_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveKimiCodeUsageEndpoint(configuredBaseUrl?: string): string | undefined {
  const candidate = configuredBaseUrl?.trim() || "https://api.kimi.com/coding/";
  try {
    const url = new URL(candidate);
    const path = url.pathname.replace(/\/+$/, "");
    const usageUrl = KIMI_CODE_USAGE_URLS[url.origin.toLowerCase()];
    if (usageUrl && (path === "/coding" || path === "/coding/v1")) {
      return usageUrl;
    }
  } catch {
    // Invalid and custom endpoints deliberately do not receive a usage probe.
  }
  return undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
}

function parseResetAt(value: unknown): number | undefined {
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const numeric = finiteNumber(value);
  if (numeric === undefined || numeric <= 0) {
    return undefined;
  }
  return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
}

function durationLabel(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const duration = finiteNumber(value.duration);
  if (duration === undefined || duration <= 0) {
    return undefined;
  }
  const unit = typeof value.timeUnit === "string" ? value.timeUnit.trim().toUpperCase() : "";
  if (unit === "TIME_UNIT_MINUTE") {
    return duration >= 60 && duration % 60 === 0 ? `${duration / 60}h` : `${duration}m`;
  }
  if (unit === "TIME_UNIT_HOUR") {
    return `${duration}h`;
  }
  if (unit === "TIME_UNIT_DAY") {
    return duration === 1 ? "Day" : `${duration}d`;
  }
  if (unit === "TIME_UNIT_WEEK") {
    return duration === 1 ? "Week" : `${duration}w`;
  }
  return undefined;
}

function usageWindow(value: unknown, label: string): UsageWindow | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const used = finiteNumber(value.used);
  const limit = finiteNumber(value.limit);
  if (used === undefined || limit === undefined || limit <= 0) {
    return undefined;
  }
  const resetAt = parseResetAt(value.resetTime);
  return {
    label,
    usedPercent: clampPercent((used / limit) * 100),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function fixedPointToCents(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  if (numeric === undefined || numeric < 0) {
    return undefined;
  }
  const cents = numeric / FIXED_POINT_CENTS;
  if (cents > 0 && cents < 1) {
    return 1;
  }
  return Math.round(cents);
}

function moneyCurrency(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.currency !== "string") {
    return undefined;
  }
  const currency = value.currency.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? currency : undefined;
}

function extraUsageBalance(value: unknown): ProviderUsageBalance | undefined {
  if (!isRecord(value) || !isRecord(value.balance) || value.balance.type !== "BOOSTER") {
    return undefined;
  }
  const totalCents = fixedPointToCents(value.balance.amount);
  if (totalCents === undefined || totalCents <= 0) {
    return undefined;
  }
  const balanceCents = fixedPointToCents(value.balance.amountLeft) ?? 0;
  const currency = moneyCurrency(value.monthlyChargeLimit) ?? moneyCurrency(value.monthlyUsed) ?? "USD";
  return {
    label: "Extra Usage",
    amount: (balanceCents / 100).toFixed(2),
    currency,
  };
}

function parseKimiCodeUsage(value: unknown): {
  windows: UsageWindow[];
  balance?: ProviderUsageBalance;
} {
  if (!isRecord(value)) {
    return { windows: [] };
  }
  const windows: UsageWindow[] = [];
  const summary = usageWindow(value.usage, "Week");
  if (summary) {
    windows.push(summary);
  }
  if (Array.isArray(value.limits)) {
    for (const entry of value.limits) {
      if (!isRecord(entry)) {
        continue;
      }
      const label = durationLabel(entry.window);
      if (!label) {
        continue;
      }
      const window = usageWindow(entry.detail, label);
      if (window) {
        windows.push(window);
      }
    }
  }

  const deduped = windows.filter(
    (window, index, entries) =>
      entries.findIndex((candidate) => candidate.label === window.label && candidate.resetAt === window.resetAt) ===
      index,
  );
  const balance = extraUsageBalance(value.boosterWallet);
  return { windows: deduped, ...(balance ? { balance } : {}) };
}

export async function fetchKimiCodeUsage(
  apiKey: string,
  configuredBaseUrl: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  // The deadline covers reading the reply, not only its headers.
  return await withTimeout((signal) => readKimiCodeUsage(apiKey, configuredBaseUrl, fetchFn, signal), {
    timeoutMs,
    label: "Kimi usage",
  });
}

async function readKimiCodeUsage(
  apiKey: string,
  configuredBaseUrl: string | undefined,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<ProviderUsageSnapshot> {
  const endpoint = resolveKimiCodeUsageEndpoint(configuredBaseUrl);
  if (!endpoint) {
    return {
      provider: "kimi",
      displayName: PROVIDER_LABELS.kimi,
      windows: [],
    };
  }
  const res = await fetchFn(endpoint, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    signal,
  });

  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: "kimi",
      status: res.status,
      response: res,
    });
  }

  const payload = await res.json().catch(() => null);
  const parsed = parseKimiCodeUsage(payload);
  if (parsed.windows.length === 0 && !parsed.balance) {
    return buildUsageErrorSnapshot("kimi", "Unsupported response shape");
  }
  return {
    provider: "kimi",
    displayName: PROVIDER_LABELS.kimi,
    windows: parsed.windows,
    ...(parsed.balance ? { balance: parsed.balance } : {}),
  };
}
