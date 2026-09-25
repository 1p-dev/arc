import { describe, expect, it, vi } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../test-utils/provider-usage-fetch.js";
import { fetchKimiCodeUsage, resolveKimiCodeUsageEndpoint } from "./provider-usage.fetch.kimi.js";

describe("fetchKimiCodeUsage", () => {
  it("reads the official weekly and five-hour windows plus Extra Usage balance", async () => {
    const mockFetch = createProviderUsageFetch(async (url, init) => {
      expect(url).toBe("https://api.kimi.com/coding/v1/usages");
      expect(init?.method).toBe("GET");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer kimi-code-key");
      expect(headers.get("accept")).toBe("application/json");
      return makeResponse(200, {
        usage: {
          used: "250",
          limit: "1000",
          resetTime: "2026-08-17T00:00:00Z",
        },
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: {
              used: "1",
              limit: "100",
              resetTime: "2026-08-12T15:00:00Z",
            },
          },
        ],
        boosterWallet: {
          balance: {
            type: "BOOSTER",
            amount: "2000000000",
            amountLeft: "1250000000",
          },
          monthlyChargeLimit: { priceInCents: "5000", currency: "usd" },
        },
      });
    });

    await expect(fetchKimiCodeUsage("kimi-code-key", undefined, 5000, mockFetch)).resolves.toEqual({
      provider: "kimi",
      displayName: "Kimi Code",
      windows: [
        {
          label: "Week",
          usedPercent: 25,
          resetAt: Date.parse("2026-08-17T00:00:00Z"),
        },
        {
          label: "5h",
          usedPercent: 1,
          resetAt: Date.parse("2026-08-12T15:00:00Z"),
        },
      ],
      balance: {
        label: "Extra Usage",
        amount: "12.50",
        currency: "USD",
      },
    });
  });

  it("accepts numeric resets and omits invalid or zero-limit rows", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        usage: { used: "4", limit: "0" },
        limits: [
          {
            window: { duration: 1, timeUnit: "TIME_UNIT_DAY" },
            detail: { used: "5", limit: "10", resetTime: 1_700_000_000 },
          },
          {
            window: { duration: 4, timeUnit: "TIME_UNIT_UNKNOWN" },
            detail: { used: "1", limit: "10" },
          },
        ],
      }),
    );

    const result = await fetchKimiCodeUsage("key", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([{ label: "Day", usedPercent: 50, resetAt: 1_700_000_000_000 }]);
    expect(result.balance).toBeUndefined();
  });

  it("returns normalized errors for HTTP failures and unsupported payloads", async () => {
    const failedFetch = createProviderUsageFetch(async () => makeResponse(401, "unauthorized"));
    const malformedFetch = createProviderUsageFetch(async () =>
      makeResponse(200, { usage: { used: "10 tokens", limit: "100" }, limits: [] }),
    );

    await expect(fetchKimiCodeUsage("key", undefined, 5000, failedFetch)).resolves.toMatchObject({
      provider: "kimi",
      error: "HTTP 401",
      windows: [],
    });
    await expect(fetchKimiCodeUsage("key", undefined, 5000, malformedFetch)).resolves.toMatchObject({
      provider: "kimi",
      error: "Unsupported response shape",
      windows: [],
    });
  });

  it("never sends a custom-host key to the official Kimi usage endpoint", async () => {
    const mockFetch = vi.fn<typeof fetch>();

    await expect(
      fetchKimiCodeUsage("proxy-key", "https://kimi-proxy.example/v1", 5000, mockFetch),
    ).resolves.toMatchObject({ provider: "kimi", windows: [] });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(resolveKimiCodeUsageEndpoint("https://api.kimi.com.evil.example/coding")).toBeUndefined();
    expect(resolveKimiCodeUsageEndpoint("https://api.kimi.ai.evil.example/coding")).toBeUndefined();
  });

  it("asks each Kimi Code service for its own accounts' usage, and China where no host is named", () => {
    expect(resolveKimiCodeUsageEndpoint("https://api.kimi.ai/coding/")).toBe("https://api.kimi.ai/coding/v1/usages");
    expect(resolveKimiCodeUsageEndpoint("https://api.kimi.ai/coding/v1")).toBe("https://api.kimi.ai/coding/v1/usages");
    expect(resolveKimiCodeUsageEndpoint("https://api.kimi.com/coding/")).toBe("https://api.kimi.com/coding/v1/usages");
    expect(resolveKimiCodeUsageEndpoint(undefined)).toBe("https://api.kimi.com/coding/v1/usages");
  });
});
