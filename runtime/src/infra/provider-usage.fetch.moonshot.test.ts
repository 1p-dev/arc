import { describe, expect, it, vi } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../test-utils/provider-usage-fetch.js";
import {
  fetchMoonshotUsage,
  resolveMoonshotBalanceEndpoint,
} from "./provider-usage.fetch.moonshot.js";

describe("fetchMoonshotUsage", () => {
  it("reads USD available balance from the official .ai endpoint", async () => {
    const mockFetch = createProviderUsageFetch(async (url, init) => {
      expect(url).toBe("https://api.moonshot.ai/v1/users/me/balance");
      expect(init?.method).toBe("GET");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer moonshot-key");
      expect(headers.get("accept")).toBe("application/json");
      return makeResponse(200, { data: { available_balance: "42.5000" } });
    });

    await expect(
      fetchMoonshotUsage("moonshot-key", "https://api.moonshot.ai/v1", 5000, mockFetch),
    ).resolves.toEqual({
      provider: "moonshot",
      displayName: "Kimi API",
      windows: [],
      balance: {
        label: "Available balance",
        amount: "42.5000",
        currency: "USD",
      },
    });
  });

  it("uses CNY for the official .cn endpoint", async () => {
    const mockFetch = createProviderUsageFetch(async (url) => {
      expect(url).toBe("https://api.moonshot.cn/v1/users/me/balance");
      return makeResponse(200, { data: { available_balance: 18.25 } });
    });

    const result = await fetchMoonshotUsage("key", "https://api.moonshot.cn/v1/", 5000, mockFetch);
    expect(result.balance).toEqual({
      label: "Available balance",
      amount: "18.25",
      currency: "CNY",
    });
  });

  it("never sends a balance probe to custom or invalid hosts", async () => {
    const mockFetch = vi.fn<typeof fetch>();

    for (const baseUrl of ["https://proxy.example.com/v1", "not a url"]) {
      await expect(fetchMoonshotUsage("key", baseUrl, 5000, mockFetch)).resolves.toMatchObject({
        provider: "moonshot",
        windows: [],
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
    expect(
      resolveMoonshotBalanceEndpoint("https://api.moonshot.ai.evil.example/v1"),
    ).toBeUndefined();
  });

  it("defaults to .ai and normalizes HTTP and payload errors", async () => {
    const failedFetch = createProviderUsageFetch(async (url) => {
      expect(url).toBe("https://api.moonshot.ai/v1/users/me/balance");
      return makeResponse(429, "limited");
    });
    const malformedFetch = createProviderUsageFetch(async () =>
      makeResponse(200, { data: { available_balance: "not-money" } }),
    );

    await expect(fetchMoonshotUsage("key", undefined, 5000, failedFetch)).resolves.toMatchObject({
      provider: "moonshot",
      error: "HTTP 429",
      windows: [],
    });
    await expect(fetchMoonshotUsage("key", undefined, 5000, malformedFetch)).resolves.toMatchObject(
      {
        provider: "moonshot",
        error: "Unsupported response shape",
        windows: [],
      },
    );
  });
});
