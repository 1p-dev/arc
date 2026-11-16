import { describe, expect, it, vi } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../test-utils/provider-usage-fetch.js";
import { fetchXaiUsage, XAI_BILLING_URL } from "./provider-usage.fetch.xai.js";

// Recorded shapes of the Grok CLI billing read (`config.creditUsagePercent`,
// `config.currentPeriod`, `config.onDemandUsed` / `onDemandCap`,
// `config.prepaidBalance`, `config.productUsage`), with made-up figures.
const WEEK_START = "2026-11-10T00:00:00Z";
const WEEK_END = "2026-11-17T00:00:00Z";

const weeklyPartlyUsed = {
  config: {
    creditUsagePercent: 37.5,
    currentPeriod: { start: WEEK_START, end: WEEK_END },
    prepaidBalance: 0,
    productUsage: [{ product: "grok-cli", creditUsagePercent: 37.5 }],
  },
};

const weeklyFullOnDemandRoom = {
  config: {
    creditUsagePercent: 100,
    currentPeriod: { start: WEEK_START, end: WEEK_END },
    onDemandUsed: 5,
    onDemandCap: 20,
    prepaidBalance: 12.5,
  },
};

function replying(status: number, body: unknown) {
  return createProviderUsageFetch(async () => makeResponse(status, body));
}

describe("fetchXaiUsage", () => {
  it("reads the sign-in's billing with its bearer and the Grok CLI token-auth header", async () => {
    const mockFetch = createProviderUsageFetch(async (url, init) => {
      expect(url).toBe(XAI_BILLING_URL);
      expect(url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer grok-sign-in-token");
      expect(headers.get("x-xai-token-auth")).toBe("xai-grok-cli");
      return makeResponse(200, weeklyPartlyUsed);
    });

    await expect(fetchXaiUsage("grok-sign-in-token", 5000, mockFetch)).resolves.toEqual({
      provider: "xai",
      displayName: "xAI",
      windows: [{ label: "Week", usedPercent: 37.5, resetAt: Date.parse(WEEK_END) }],
    });
  });

  it("names a weekly allowance Week, so the Accounts row draws its week bar", async () => {
    const monthly = {
      config: { creditUsagePercent: 10, currentPeriod: { start: "2026-11-01T00:00:00Z", end: "2026-12-01T00:00:00Z" } },
    };
    const unmeasured = { config: { creditUsagePercent: 10, currentPeriod: { end: WEEK_END } } };
    const epochSeconds = {
      config: {
        creditUsagePercent: 10,
        currentPeriod: { startTime: Date.parse(WEEK_START) / 1000, endTime: String(Date.parse(WEEK_END) / 1000) },
      },
    };

    expect((await fetchXaiUsage("t", 5000, replying(200, monthly))).windows[0]?.label).toBe("Month");
    expect((await fetchXaiUsage("t", 5000, replying(200, unmeasured))).windows[0]).toEqual({
      label: "Allowance",
      usedPercent: 10,
      resetAt: Date.parse(WEEK_END),
    });
    expect((await fetchXaiUsage("t", 5000, replying(200, epochSeconds))).windows[0]).toEqual({
      label: "Week",
      usedPercent: 10,
      resetAt: Date.parse(WEEK_END),
    });
  });

  it("reads a period with no percent as an unused allowance, since protobuf JSON leaves zero out", async () => {
    const fresh = { config: { currentPeriod: { start: WEEK_START, end: WEEK_END } } };
    expect((await fetchXaiUsage("t", 5000, replying(200, fresh))).windows).toEqual([
      { label: "Week", usedPercent: 0, resetAt: Date.parse(WEEK_END) },
    ]);
    expect((await fetchXaiUsage("t", 5000, replying(200, { config: {} }))).windows).toEqual([]);
  });

  it("maps on-demand usage to extra usage, so a full allowance with room on the cap can still serve", async () => {
    const result = await fetchXaiUsage("t", 5000, replying(200, weeklyFullOnDemandRoom));

    expect(result.windows).toEqual([{ label: "Week", usedPercent: 100, resetAt: Date.parse(WEEK_END) }]);
    expect(result.extraUsage).toEqual({
      enabled: true,
      canServe: true,
      spendLimitReached: false,
      usedPercent: 25,
      monthlyLimit: 20,
      usedCredits: 5,
      currency: "USD",
      decimalPlaces: 2,
    });
    expect(result.balance).toEqual({ label: "Prepaid balance", amount: "12.50", currency: "USD" });
  });

  it("stops serving once on-demand usage reaches its cap, and has none when the cap is zero", async () => {
    const capped = { config: { ...weeklyFullOnDemandRoom.config, onDemandUsed: "20", onDemandCap: "20" } };
    const off = { config: { ...weeklyFullOnDemandRoom.config, onDemandUsed: 0, onDemandCap: 0 } };

    expect((await fetchXaiUsage("t", 5000, replying(200, capped))).extraUsage).toMatchObject({
      enabled: true,
      canServe: false,
      spendLimitReached: true,
      usedPercent: 100,
    });
    expect((await fetchXaiUsage("t", 5000, replying(200, off))).extraUsage).toMatchObject({
      enabled: false,
      canServe: false,
    });
  });

  it("leaves out a zero prepaid balance and absent on-demand usage", async () => {
    const result = await fetchXaiUsage("t", 5000, replying(200, weeklyPartlyUsed));
    expect(result.balance).toBeUndefined();
    expect(result.extraUsage).toBeUndefined();
  });

  it("reads money and percent fields wrapped as { val } (a number or a numeric string) the same as plain ones", async () => {
    const wrapped = {
      config: {
        creditUsagePercent: { val: 100 },
        currentPeriod: { start: WEEK_START, end: WEEK_END },
        onDemandUsed: { val: 5 },
        onDemandCap: { val: "20" },
        prepaidBalance: { val: "12.5" },
      },
    };
    const plain = await fetchXaiUsage("t", 5000, replying(200, weeklyFullOnDemandRoom));
    const result = await fetchXaiUsage("t", 5000, replying(200, wrapped));

    expect(result).toEqual(plain);
    expect(result.extraUsage).toMatchObject({ monthlyLimit: 20, usedCredits: 5, usedPercent: 25, canServe: true });
    expect(result.balance).toEqual({ label: "Prepaid balance", amount: "12.50", currency: "USD" });

    const percentOnly = { config: { creditUsagePercent: { val: "37.5" }, currentPeriod: { end: WEEK_END } } };
    expect((await fetchXaiUsage("t", 5000, replying(200, percentOnly))).windows[0]?.usedPercent).toBe(37.5);
  });

  it("drops a wrapped or plain field that is missing, empty or not a number", async () => {
    const dropped = {
      config: {
        currentPeriod: { start: WEEK_START, end: WEEK_END },
        onDemandUsed: { val: 3 },
        onDemandCap: {},
        prepaidBalance: { val: 0 },
      },
    };
    const result = await fetchXaiUsage("t", 5000, replying(200, dropped));
    expect(result.windows).toEqual([{ label: "Week", usedPercent: 0, resetAt: Date.parse(WEEK_END) }]);
    expect(result.extraUsage).toBeUndefined();
    expect(result.balance).toBeUndefined();

    const junk = { config: { creditUsagePercent: { val: "n/a" }, onDemandCap: { val: null }, prepaidBalance: [] } };
    const junked = await fetchXaiUsage("t", 5000, replying(200, junk));
    expect(junked.windows).toEqual([]);
    expect(junked.extraUsage).toBeUndefined();
    expect(junked.balance).toBeUndefined();
  });

  it("never sends an xAI API key to the billing proxy", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    for (const key of ["xai-inference-key", " XAI-inference-key"]) {
      await expect(fetchXaiUsage(key, 5000, mockFetch)).resolves.toEqual({
        provider: "xai",
        displayName: "xAI",
        windows: [],
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("reads an expired sign-in, a rate limit and an unknown reply as errors", async () => {
    expect(await fetchXaiUsage("t", 5000, replying(401, "unauthorized"))).toMatchObject({ error: "Token expired" });

    const limited = createProviderUsageFetch(
      async () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
    );
    const rateLimited = await fetchXaiUsage("t", 5000, limited);
    expect(rateLimited.error).toBe("HTTP 429");
    expect(rateLimited.refreshIssue?.retryAt).toBeGreaterThan(Date.now());

    expect(await fetchXaiUsage("t", 5000, replying(200, { plan: "SuperGrok" }))).toMatchObject({
      windows: [],
      error: "Unsupported response shape",
    });
    expect(await fetchXaiUsage("t", 5000, replying(200, "not json"))).toMatchObject({
      error: "Unsupported response shape",
    });
  });
});
