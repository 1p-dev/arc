import { parseFiniteNumber as parseFiniteNumberish } from "./parse-finite-number.js";
import { PROVIDER_LABELS } from "./provider-usage.shared.js";
import type { ProviderUsageSnapshot, UsageProviderId } from "./provider-usage.types.js";

export async function fetchJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(controller.abort.bind(controller), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function parseFiniteNumber(value: unknown): number | undefined {
  return parseFiniteNumberish(value);
}

type BuildUsageHttpErrorSnapshotOptions = {
  provider: UsageProviderId;
  status: number;
  message?: string;
  tokenExpiredStatuses?: readonly number[];
  response?: Response;
  now?: number;
};

function parseResetHeader(value: string | null): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveUsageRetryAt(headers: Headers, now = Date.now()): number | undefined {
  const candidates: number[] = [];
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      candidates.push(now + seconds * 1000);
    } else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed)) {
        candidates.push(parsed);
      }
    }
  }
  for (const name of [
    "x-ratelimit-reset",
    "x-rate-limit-reset",
    "ratelimit-reset",
    "anthropic-ratelimit-requests-reset",
  ]) {
    const parsed = parseResetHeader(headers.get(name));
    if (parsed !== undefined) {
      candidates.push(parsed);
    }
  }
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

export function buildUsageErrorSnapshot(
  provider: UsageProviderId,
  error: string,
): ProviderUsageSnapshot {
  return {
    provider,
    displayName: PROVIDER_LABELS[provider],
    windows: [],
    error,
  };
}

export function buildUsageHttpErrorSnapshot(
  options: BuildUsageHttpErrorSnapshotOptions,
): ProviderUsageSnapshot {
  const tokenExpiredStatuses = options.tokenExpiredStatuses ?? [];
  if (tokenExpiredStatuses.includes(options.status)) {
    return buildUsageErrorSnapshot(options.provider, "Token expired");
  }
  const suffix = options.message?.trim() ? `: ${options.message.trim()}` : "";
  const snapshot = buildUsageErrorSnapshot(options.provider, `HTTP ${options.status}${suffix}`);
  const retryAt = options.response
    ? resolveUsageRetryAt(options.response.headers, options.now)
    : undefined;
  if (retryAt === undefined) {
    return snapshot;
  }
  return {
    ...snapshot,
    refreshIssue: {
      message: snapshot.error ?? `HTTP ${options.status}`,
      observedAt: options.now ?? Date.now(),
      retryAt,
    },
  };
}
