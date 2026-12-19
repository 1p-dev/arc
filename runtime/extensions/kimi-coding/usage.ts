import {
  buildUsageErrorSnapshot,
  buildUsageHttpErrorSnapshot,
  clampPercent,
  PROVIDER_LABELS,
  withTimeout,
  type ProviderUsageBalance,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "player-one/plugin-sdk/provider-usage";
import { createSubsystemLogger } from "player-one/plugin-sdk/runtime-env";
import { KIMI_BASE_URL } from "./provider-catalog.js";

const log = createSubsystemLogger("provider-usage/kimi");

// A UI can poll usage.status every few seconds, so the same failure is logged
// once per host and error text per window, and the record stays small.
const FAILURE_LOG_WINDOW_MS = 10 * 60 * 1000;
const FAILURE_LOG_MAX_ENTRIES = 32;
const failureLoggedAt = new Map<string, number>();

/**
 * One warn line per distinct failure: the usage host (never the key, path or
 * query) and the error, which holds the HTTP status or, for a shape miss, the
 * reply's top-level key names only.
 */
function warnKimiUsageFailure(endpoint: string, error: string, now = Date.now()): void {
  const host = new URL(endpoint).host;
  const key = `${host}\n${error}`;
  const last = failureLoggedAt.get(key);
  if (last !== undefined && now - last < FAILURE_LOG_WINDOW_MS) {
    return;
  }
  if (failureLoggedAt.size >= FAILURE_LOG_MAX_ENTRIES) {
    for (const [entry, at] of failureLoggedAt) {
      if (now - at >= FAILURE_LOG_WINDOW_MS) {
        failureLoggedAt.delete(entry);
      }
    }
    if (failureLoggedAt.size >= FAILURE_LOG_MAX_ENTRIES) {
      failureLoggedAt.clear();
    }
  }
  failureLoggedAt.set(key, now);
  log.warn("kimi usage read failed", { evt: "kimi-usage-failed", host, error: error.slice(0, 400) });
}

/** For tests: forget which failures were already logged. */
export function resetKimiUsageFailureLogForTest(): void {
  failureLoggedAt.clear();
}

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
  // With no configured base URL (config or a stored connection, both in
  // `models.providers` once loadConfig has merged the providers store), usage
  // asks the host chat's own provider uses with no connection.
  const candidate = configuredBaseUrl?.trim() || KIMI_BASE_URL;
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

// The current reply: `usages` holds one entry per window, each a used ratio
// (0 to 1) and an ISO reset time, as Kimi Code's own client reads it
// (MoonshotAI/kimi-code, packages/account/src/managed-usage.ts).
// `limit_month_code` is a share of `limit_month_total`, so it is not a window.
const RATIO_WINDOWS: ReadonlyArray<readonly [key: string, label: string]> = [
  ["limit_5h", "5h"],
  ["limit_7d", "Week"],
  ["limit_month_total", "Month"],
];

function ratioWindow(value: unknown, label: string): UsageWindow | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const ratio = finiteNumber(value.used_ratio);
  if (ratio === undefined) {
    return undefined;
  }
  const resetAt = parseResetAt(value.reset_time);
  return {
    label,
    usedPercent: clampPercent(ratio * 100),
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

function ratioWindows(value: unknown): UsageWindow[] {
  if (!isRecord(value)) {
    return [];
  }
  const windows: UsageWindow[] = [];
  for (const [key, label] of RATIO_WINDOWS) {
    const window = ratioWindow(value[key], label);
    if (window) {
      windows.push(window);
    }
  }
  return windows;
}

// Names what a reply that gave no window lacked, with its top-level keys (names
// only, never values), so a new shape can be read from the error alone.
function unsupportedShapeError(value: unknown): string {
  const expected = "expected usages.limit_5h/limit_7d with used_ratio, or usage/limits[] with used and limit";
  if (!isRecord(value)) {
    const kind = value === null ? "null" : Array.isArray(value) ? "an array" : typeof value;
    return `Unsupported response shape: the reply is ${kind}, not an object; ${expected}`;
  }
  const keys = Object.keys(value);
  const shown = keys
    .slice(0, 12)
    .map((key) => key.slice(0, 40))
    .join(", ");
  const more = keys.length > 12 ? `, and ${keys.length - 12} more` : "";
  return `Unsupported response shape: no usable window; ${expected}; top-level keys: ${shown || "none"}${more}`;
}

function parseKimiCodeUsage(value: unknown): {
  windows: UsageWindow[];
  balance?: ProviderUsageBalance;
} {
  if (!isRecord(value)) {
    return { windows: [] };
  }
  const balance = extraUsageBalance(value.boosterWallet);
  // A current reply still carries the older `limits[]` beside `usages` (seen
  // 17 Dec 2026), with the same 5h window at a finer reset time, so `usages`
  // wins: the older form only fills labels `usages` lacks.
  const current = ratioWindows(value.usages);
  const windows: UsageWindow[] = [];
  // The older reply: a weekly `usage` summary plus `limits[]` by duration.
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
  const currentLabels = new Set(current.map((window) => window.label));
  const older = deduped.filter((window) => !currentLabels.has(window.label));
  return { windows: [...current, ...older], ...(balance ? { balance } : {}) };
}

export async function fetchKimiCodeUsage(
  apiKey: string,
  configuredBaseUrl: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  const endpoint = resolveKimiCodeUsageEndpoint(configuredBaseUrl);
  if (!endpoint) {
    return {
      provider: "kimi",
      displayName: PROVIDER_LABELS.kimi,
      windows: [],
    };
  }
  let snapshot: ProviderUsageSnapshot;
  try {
    // The deadline covers reading the reply, not only its headers.
    snapshot = await withTimeout((signal) => readKimiCodeUsage(apiKey, endpoint, fetchFn, signal), {
      timeoutMs,
      label: "Kimi usage",
    });
  } catch (error) {
    // Timeouts and network failures still reach the caller as before.
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : "non-error rejection";
    warnKimiUsageFailure(endpoint, reason);
    throw error;
  }
  if (snapshot.error) {
    warnKimiUsageFailure(endpoint, snapshot.error);
  }
  return snapshot;
}

async function readKimiCodeUsage(
  apiKey: string,
  endpoint: string,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<ProviderUsageSnapshot> {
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
    return buildUsageErrorSnapshot("kimi", unsupportedShapeError(payload));
  }
  return {
    provider: "kimi",
    displayName: PROVIDER_LABELS.kimi,
    windows: parsed.windows,
    ...(parsed.balance ? { balance: parsed.balance } : {}),
  };
}
