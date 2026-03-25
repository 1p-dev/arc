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
    usageInflight = gw.request("usage.status").then(
      (res) => {
        usageInflight = null;
        if (!res.ok || !res.payload) return null;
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

export async function primeProviderUsage(gw: GatewayClient): Promise<void> {
  // Best-effort warm-up with short timeout to avoid blocking startup
  // when provider API keys are not yet configured.
  const timeoutMs = 5_000;
  try {
    const result = await Promise.race([
      loadProviderUsage(gw, { force: true }),
      new Promise<null>((_, reject) => 
        setTimeout(() => reject(new Error("usage.status timeout")), timeoutMs)
      ),
    ]);
    if (!result) return;
  } catch {
    // Warm-up is best-effort only. The regular hook will surface errors.
  }
}
