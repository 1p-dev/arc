import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../../test/helpers/extensions/provider-usage-fetch.js";

const logger = vi.hoisted(() => {
  const instance = {
    subsystem: "provider-usage/kimi",
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => instance,
  };
  return instance;
});

vi.mock("player-one/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/runtime-env")>()),
  createSubsystemLogger: () => logger,
}));

const { fetchKimiCodeUsage, resetKimiUsageFailureLogForTest, resolveKimiCodeUsageEndpoint } =
  await import("./usage.js");
const { buildKimiCodingProvider, KIMI_BASE_URL } = await import("./provider-catalog.js");

beforeEach(() => {
  resetKimiUsageFailureLogForTest();
  logger.warn.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// A real reply from api.kimi.ai for a Kimi Code membership (17 Dec 2026,
// 11:12 Malta), unchanged: it carries the older `limits[]` and `usages` side by side.
const realReply: unknown = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures/usages-api-kimi-ai-2026-12-17.json"),
    "utf8",
  ),
);

describe("fetchKimiCodeUsage", () => {
  it("reads a real reply once per window: usages wins over the same 5h in limits[]", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(200, realReply));

    await expect(fetchKimiCodeUsage("kimi-code-key", "https://api.kimi.ai/coding/", 5000, mockFetch)).resolves.toEqual({
      provider: "kimi",
      displayName: "Kimi Code",
      windows: [
        { label: "5h", usedPercent: 24.01, resetAt: Date.parse("2026-12-17T11:00:58Z") },
        { label: "Month", usedPercent: 18.58, resetAt: Date.parse("2026-12-22T00:00:00Z") },
      ],
    });
  });

  it("reads a month-only reply, as when no five-hour window is open, instead of erroring", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        limits: [],
        usages: {
          limit_month_total: { used_ratio: 0.1858, reset_time: "2026-12-22T00:00:00Z" },
          limit_month_code: { used_ratio: 0.1858, reset_time: "2026-12-22T00:00:00Z" },
        },
      }),
    );

    const result = await fetchKimiCodeUsage("key", undefined, 5000, mockFetch);
    expect(result.error).toBeUndefined();
    expect(result.windows).toEqual([
      { label: "Month", usedPercent: 18.58, resetAt: Date.parse("2026-12-22T00:00:00Z") },
    ]);
  });

  it("lets the older form fill only the labels usages lacks", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        usage: { used: "30", limit: "100", resetTime: "2026-12-21T00:00:00Z" },
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { used: "50", limit: "100", resetTime: "2026-12-17T11:00:58.672809Z" },
          },
        ],
        usages: { limit_5h: { used_ratio: 0.2401, reset_time: "2026-12-17T11:00:58Z" } },
      }),
    );

    const result = await fetchKimiCodeUsage("key", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([
      { label: "5h", usedPercent: 24.01, resetAt: Date.parse("2026-12-17T11:00:58Z") },
      { label: "Week", usedPercent: 30, resetAt: Date.parse("2026-12-21T00:00:00Z") },
    ]);
  });

  it("reads the current usages reply: five-hour, weekly and monthly ratios plus Extra Usage", async () => {
    // The shape Kimi Code's own client parses (MoonshotAI/kimi-code,
    // packages/account/src/managed-usage.ts and its test fixture).
    const mockFetch = createProviderUsageFetch(async (url) => {
      expect(url).toBe("https://api.kimi.ai/coding/v1/usages");
      return makeResponse(200, {
        goods_version: 2,
        usages: {
          limit_5h: { used_ratio: 0.3, reset_time: "2026-09-11T18:00:00Z" },
          limit_7d: { used_ratio: 0.2, reset_time: "2026-09-17T00:00:00Z" },
          limit_month_total: { used_ratio: 0.4, reset_time: "2026-10-01T00:00:00Z" },
          limit_month_code: { used_ratio: 0.25, reset_time: "2026-10-01T00:00:00Z" },
        },
        boosterWallet: {
          balance: { type: "BOOSTER", amount: "2000000000", amountLeft: "1250000000" },
          monthlyChargeLimit: { priceInCents: "5000", currency: "usd" },
        },
      });
    });

    await expect(fetchKimiCodeUsage("kimi-code-key", "https://api.kimi.ai/coding/", 5000, mockFetch)).resolves.toEqual({
      provider: "kimi",
      displayName: "Kimi Code",
      windows: [
        { label: "5h", usedPercent: 30, resetAt: Date.parse("2026-09-11T18:00:00Z") },
        { label: "Week", usedPercent: 20, resetAt: Date.parse("2026-09-17T00:00:00Z") },
        { label: "Month", usedPercent: 40, resetAt: Date.parse("2026-10-01T00:00:00Z") },
      ],
      balance: { label: "Extra Usage", amount: "12.50", currency: "USD" },
    });
  });

  it("takes string ratios, keeps a window with no reset, and drops entries with no ratio", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        usages: {
          limit_5h: { used_ratio: "0.125" },
          limit_7d: { reset_time: "2026-09-17T00:00:00Z" },
          limit_month_total: "half",
          limit_month_code: { used_ratio: 0.25 },
        },
      }),
    );

    const result = await fetchKimiCodeUsage("key", undefined, 5000, mockFetch);
    expect(result.error).toBeUndefined();
    expect(result.windows).toEqual([{ label: "5h", usedPercent: 12.5 }]);
  });

  it("reads the older weekly and five-hour windows plus Extra Usage balance", async () => {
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
      error:
        "Unsupported response shape: no usable window; expected usages.limit_5h/limit_7d with used_ratio, " +
        "or usage/limits[] with used and limit; top-level keys: usage, limits",
      windows: [],
    });
  });

  it("names what an unknown reply lacked, by its key names and never its values", async () => {
    const unknownFetch = createProviderUsageFetch(async () =>
      makeResponse(200, { quota: { fiveHour: "secret-looking-value" }, plan: "pro" }),
    );
    const listFetch = createProviderUsageFetch(async () => makeResponse(200, [{ used_ratio: 0.5 }]));
    const textFetch = createProviderUsageFetch(async () => makeResponse(200, "not json"));

    const unknown = await fetchKimiCodeUsage("key", undefined, 5000, unknownFetch);
    expect(unknown).toMatchObject({ provider: "kimi", windows: [] });
    expect(unknown.error).toContain("no usable window");
    expect(unknown.error).toContain("expected usages.limit_5h/limit_7d with used_ratio");
    expect(unknown.error).toContain("top-level keys: quota, plan");
    expect(unknown.error).not.toContain("secret-looking-value");
    expect(unknown.error).not.toMatch(/\bpro\b/);

    expect((await fetchKimiCodeUsage("key", undefined, 5000, listFetch)).error).toContain(
      "the reply is an array, not an object",
    );
    expect((await fetchKimiCodeUsage("key", undefined, 5000, textFetch)).error).toContain(
      "the reply is null, not an object",
    );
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

  it("with no configured base URL, asks the same host chat's provider uses", () => {
    const chatOrigin = new URL(buildKimiCodingProvider().baseUrl).origin;
    expect(new URL(resolveKimiCodeUsageEndpoint(undefined) ?? "").origin).toBe(chatOrigin);
    expect(new URL(resolveKimiCodeUsageEndpoint("") ?? "").origin).toBe(chatOrigin);
    expect(new URL(resolveKimiCodeUsageEndpoint(KIMI_BASE_URL) ?? "").origin).toBe(chatOrigin);
  });
});

describe("Kimi usage failure log", () => {
  it("warns once per host and error with the HTTP status, then again after the window", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const failedFetch = createProviderUsageFetch(async () => makeResponse(401, "unauthorized"));

    await fetchKimiCodeUsage("kimi-code-key", undefined, 5000, failedFetch);
    await fetchKimiCodeUsage("kimi-code-key", undefined, 5000, failedFetch);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("kimi usage read failed", {
      evt: "kimi-usage-failed",
      host: "api.kimi.com",
      error: "HTTP 401",
    });

    // The same error from the other host is a distinct failure.
    await fetchKimiCodeUsage("kimi-code-key", "https://api.kimi.ai/coding/", 5000, failedFetch);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[1]?.[1]).toMatchObject({ host: "api.kimi.ai", error: "HTTP 401" });

    now.mockReturnValue(1_000_000 + 9 * 60 * 1000);
    await fetchKimiCodeUsage("kimi-code-key", undefined, 5000, failedFetch);
    expect(logger.warn).toHaveBeenCalledTimes(2);

    now.mockReturnValue(1_000_000 + 10 * 60 * 1000);
    await fetchKimiCodeUsage("kimi-code-key", undefined, 5000, failedFetch);
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it("logs a shape miss by host and key names, never the key, path or values", async () => {
    const unknownFetch = createProviderUsageFetch(async () =>
      makeResponse(200, { quota: { fiveHour: "secret-looking-value" }, plan: "pro" }),
    );

    await fetchKimiCodeUsage("kimi-code-key", "https://api.kimi.ai/coding/", 5000, unknownFetch);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [message, fields] = logger.warn.mock.calls[0] ?? [];
    expect(message).toBe("kimi usage read failed");
    expect(fields).toMatchObject({ evt: "kimi-usage-failed", host: "api.kimi.ai" });
    expect(fields.error).toContain("top-level keys: quota, plan");
    const line = JSON.stringify(logger.warn.mock.calls);
    expect(line).not.toContain("kimi-code-key");
    expect(line).not.toContain("secret-looking-value");
    expect(line).not.toContain("/coding/v1/usages");
  });

  it("logs a new error text at once, and nothing for a good read or a custom host", async () => {
    const okFetch = createProviderUsageFetch(async () =>
      makeResponse(200, { usages: { limit_5h: { used_ratio: 0.5 } } }),
    );
    await fetchKimiCodeUsage("key", undefined, 5000, okFetch);
    await fetchKimiCodeUsage("key", "https://kimi-proxy.example/v1", 5000, okFetch);
    expect(logger.warn).not.toHaveBeenCalled();

    await fetchKimiCodeUsage(
      "key",
      undefined,
      5000,
      createProviderUsageFetch(async () => makeResponse(500, "x")),
    );
    await fetchKimiCodeUsage(
      "key",
      undefined,
      5000,
      createProviderUsageFetch(async () => makeResponse(503, "x")),
    );
    expect(logger.warn.mock.calls.map(([, fields]) => fields.error)).toEqual(["HTTP 500", "HTTP 503"]);
  });

  it("logs a thrown network failure and still rejects as before", async () => {
    const brokenFetch = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(fetchKimiCodeUsage("kimi-code-key", undefined, 5000, brokenFetch)).rejects.toThrow("fetch failed");
    expect(logger.warn).toHaveBeenCalledWith("kimi usage read failed", {
      evt: "kimi-usage-failed",
      host: "api.kimi.com",
      error: "TypeError: fetch failed",
    });
  });
});
