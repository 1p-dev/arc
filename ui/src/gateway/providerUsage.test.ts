import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./client";
import {
  invalidateProviderUsage,
  loadProviderHealth,
  type ProviderHealthSummary,
} from "./providerUsage";

function gateway(summary: ProviderHealthSummary) {
  return {
    status: "connected",
    request: vi.fn(async () => ({ ok: true, payload: summary })),
  } as unknown as GatewayClient & { request: ReturnType<typeof vi.fn> };
}

beforeEach(() => invalidateProviderUsage());

describe("provider health cache", () => {
  it("deduplicates dashboard and Settings reads within the cache window", async () => {
    const summary: ProviderHealthSummary = { updatedAt: Date.now(), issues: [] };
    const gw = gateway(summary);

    await expect(loadProviderHealth(gw)).resolves.toBe(summary);
    await expect(loadProviderHealth(gw)).resolves.toBe(summary);

    expect(gw.request).toHaveBeenCalledTimes(1);
    expect(gw.request).toHaveBeenCalledWith("providers.health", {});
  });
});
