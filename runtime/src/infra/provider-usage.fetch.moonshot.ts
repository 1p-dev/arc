import { buildUsageErrorSnapshot, buildUsageHttpErrorSnapshot } from "./provider-usage.fetch.shared.js";
import { PROVIDER_LABELS } from "./provider-usage.shared.js";
import type { ProviderUsageSnapshot } from "./provider-usage.types.js";
import { withTimeout } from "./timeout.js";

const MOONSHOT_AI_ORIGIN = "https://api.moonshot.ai";
const MOONSHOT_CN_ORIGIN = "https://api.moonshot.cn";

export type MoonshotBalanceEndpoint = {
  url: string;
  currency: "USD" | "CNY";
};

export function resolveMoonshotBalanceEndpoint(configuredBaseUrl?: string): MoonshotBalanceEndpoint | undefined {
  const candidate = configuredBaseUrl?.trim() || `${MOONSHOT_AI_ORIGIN}/v1`;
  try {
    const url = new URL(candidate);
    const origin = url.origin.toLowerCase();
    if (origin === MOONSHOT_AI_ORIGIN) {
      return { url: `${MOONSHOT_AI_ORIGIN}/v1/users/me/balance`, currency: "USD" };
    }
    if (origin === MOONSHOT_CN_ORIGIN) {
      return { url: `${MOONSHOT_CN_ORIGIN}/v1/users/me/balance`, currency: "CNY" };
    }
  } catch {
    // Invalid and custom endpoints deliberately do not receive a balance probe.
  }
  return undefined;
}

function decimalAmount(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed) ? trimmed : undefined;
  }
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
}

export async function fetchMoonshotUsage(
  apiKey: string,
  configuredBaseUrl: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  // The deadline covers reading the reply, not only its headers.
  return await withTimeout((signal) => readMoonshotUsage(apiKey, configuredBaseUrl, fetchFn, signal), {
    timeoutMs,
    label: "Moonshot usage",
  });
}

async function readMoonshotUsage(
  apiKey: string,
  configuredBaseUrl: string | undefined,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<ProviderUsageSnapshot> {
  const endpoint = resolveMoonshotBalanceEndpoint(configuredBaseUrl);
  if (!endpoint) {
    return {
      provider: "moonshot",
      displayName: PROVIDER_LABELS.moonshot,
      windows: [],
    };
  }

  const res = await fetchFn(endpoint.url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    signal,
  });
  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: "moonshot",
      status: res.status,
      response: res,
    });
  }

  const payload = (await res.json().catch(() => null)) as unknown;
  const data =
    typeof payload === "object" && payload !== null && "data" in payload
      ? (payload as { data?: unknown }).data
      : undefined;
  const amount =
    typeof data === "object" && data !== null && "available_balance" in data
      ? decimalAmount((data as { available_balance?: unknown }).available_balance)
      : undefined;
  if (amount === undefined) {
    return buildUsageErrorSnapshot("moonshot", "Unsupported response shape");
  }

  return {
    provider: "moonshot",
    displayName: PROVIDER_LABELS.moonshot,
    windows: [],
    balance: {
      label: "Available balance",
      amount,
      currency: endpoint.currency,
    },
  };
}
