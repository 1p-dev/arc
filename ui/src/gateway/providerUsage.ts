import type { GatewayClient } from "./client";

export type ProviderUsageWindow = {
  label: string;
  usedPercent: number;
  resetAt?: number;
};

export type ProviderUsageSnapshot = {
  provider: string;
  displayName: string;
  windows: ProviderUsageWindow[];
  plan?: string;
  error?: string;
};

export type ProviderUsageSummary = {
  updatedAt: number;
  providers: ProviderUsageSnapshot[];
};

const USAGE_CACHE_TTL_MS = 30_000;
const USAGE_TIMEOUT_MS = 10_000;

let usageCache: { data: ProviderUsageSummary; fetchedAt: number } | null = null;
let usageInflight: Promise<ProviderUsageSummary | null> | null = null;

export function getCachedProviderUsage(): ProviderUsageSummary | null {
  return usageCache?.data ?? null;
}

export async function loadProviderUsage(
  gw: GatewayClient,
  opts: { force?: boolean } = {},
): Promise<ProviderUsageSummary | null> {
  if (gw.status !== "connected") {
    return null;
  }

  if (!opts.force && usageCache && Date.now() - usageCache.fetchedAt < USAGE_CACHE_TTL_MS) {
    return usageCache.data;
  }

  if (!usageInflight) {
    usageInflight = Promise.race([
      gw.request("usage.status"),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), USAGE_TIMEOUT_MS)),
    ]).then(
      (res) => {
        usageInflight = null;
        if (!res || !("ok" in res) || !res.ok || !res.payload) return null;
        const payload = res.payload as ProviderUsageSummary;
        usageCache = { data: payload, fetchedAt: Date.now() };
        return payload;
      },
      (err) => {
        usageInflight = null;
        throw err;
      },
    );
  }

  return await usageInflight;
}
