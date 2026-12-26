import { PROVIDER_LABELS } from "player-one/plugin-sdk/provider-usage";
import { describe, expect, it } from "vitest";
import { createProviderUsageFetch, makeResponse } from "../../test/helpers/extensions/provider-usage-fetch.js";
import { fetchCodexUsage } from "./codex-usage.js";

describe("fetchCodexUsage", () => {
  it("returns token expired for auth failures", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(401, { error: "unauthorized" }));

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.error).toBe("Token expired");
    expect(result.windows).toHaveLength(0);
  });

  it("returns HTTP status errors for non-auth failures", async () => {
    const mockFetch = createProviderUsageFetch(async () => makeResponse(429, { error: "throttled" }));

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.error).toBe("HTTP 429");
    expect(result.windows).toHaveLength(0);
  });

  it("parses windows, reset times, and plan balance", async () => {
    const mockFetch = createProviderUsageFetch(async (_url, init) => {
      const headers = (init?.headers as Record<string, string> | undefined) ?? {};
      expect(headers["ChatGPT-Account-Id"]).toBe("acct-1");
      return makeResponse(200, {
        rate_limit: {
          primary_window: {
            limit_window_seconds: 10_800,
            used_percent: 35.5,
            reset_at: 1_700_000_000,
          },
          secondary_window: {
            limit_window_seconds: 86_400,
            used_percent: 75,
            reset_at: 1_700_050_000,
          },
        },
        plan_type: "Plus",
        credits: { balance: "12.5" },
      });
    });

    const result = await fetchCodexUsage("token", "acct-1", 5000, mockFetch);

    expect(result.provider).toBe("openai-codex");
    expect(result.plan).toBe("Plus ($12.50)");
    expect(result.windows).toEqual([
      { label: "3h", usedPercent: 35.5, resetAt: 1_700_000_000_000 },
      { label: "Day", usedPercent: 75, resetAt: 1_700_050_000_000 },
    ]);
  });

  describe("limit resets", () => {
    const RESETS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
    const usage = (available: number) => ({
      rate_limit: { primary_window: { limit_window_seconds: 604_800, used_percent: 100, reset_at: 1_700_500_000 } },
      rate_limit_reset_credits: { available_count: available },
    });

    it("lists them with the account's own headers when the usage answer counts some", async () => {
      const mockFetch = createProviderUsageFetch(async (url, init) => {
        const headers = (init?.headers as Record<string, string> | undefined) ?? {};
        expect(headers["ChatGPT-Account-Id"]).toBe("acct-1");
        expect(init?.method).toBe("GET");
        return url === RESETS_URL
          ? makeResponse(200, {
              available_count: 1,
              credits: [{ id: "credit-1", reset_type: "codex_rate_limits", status: "available", expires_at: null }],
            })
          : makeResponse(200, usage(1));
      });

      const result = await fetchCodexUsage("token", "acct-1", 5000, mockFetch);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result.limitResets).toEqual({
        count: 1,
        use: "arc",
        linkUrl: "https://chatgpt.com/settings/usage",
        resets: [{ id: "credit-1", left: 1, refills: ["Week"], usableNow: true }],
        readAt: expect.any(Number),
      });
    });

    it("asks for no list when there are none", async () => {
      const mockFetch = createProviderUsageFetch(async () => makeResponse(200, usage(0)));

      const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result.limitResets).toBeUndefined();
    });

    it.each([
      ["is refused", async () => makeResponse(500, "down")],
      ["isn't JSON", async () => new Response("<html>", { status: 200 })],
      ["can't be reached", async () => Promise.reject(new Error("network"))],
      ["never answers", async () => await new Promise<Response>(() => {})],
    ])("keeps the usage and the count when the list %s", async (_name, answer) => {
      const mockFetch = createProviderUsageFetch(async (url) =>
        url === RESETS_URL ? await answer() : makeResponse(200, usage(2)),
      );

      const result = await fetchCodexUsage("token", undefined, 400, mockFetch);

      expect(result.error).toBeUndefined();
      expect(result.windows).toMatchObject([{ label: "Week", usedPercent: 100 }]);
      expect(result.limitResets).toMatchObject({ count: 2, resets: [] });
    });
  });

  it("labels weekly secondary window as Week", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: {
          primary_window: {
            limit_window_seconds: 10_800,
            used_percent: 7,
            reset_at: 1_700_000_000,
          },
          secondary_window: {
            limit_window_seconds: 604_800,
            used_percent: 10,
            reset_at: 1_700_500_000,
          },
        },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([
      { label: "3h", usedPercent: 7, resetAt: 1_700_000_000_000 },
      { label: "Week", usedPercent: 10, resetAt: 1_700_500_000_000 },
    ]);
  });

  it("parses named additional limits and filters unsupported Spark meters", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: {
          primary: {
            limit_window_seconds: 604_800,
            used_percent: 69,
            reset_at: 1_784_490_172,
          },
          secondary: null,
        },
        code_review_rate_limit: null,
        additional_rate_limits: [
          {
            limit_name: "GPT-5.3-Codex-Spark",
            metered_feature: "codex_bengalfox",
            rate_limit: {
              primary: {
                limit_window_seconds: 604_800,
                used_percent: 12,
                reset_at: 1_784_559_647,
              },
              secondary: null,
            },
          },
          {
            limit_name: "GPT-5.5-Codex",
            rate_limit: {
              primary: {
                limit_window_seconds: 604_800,
                used_percent: 24,
                reset_at: 1_784_559_648,
              },
              secondary: null,
            },
          },
        ],
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([
      { label: "Week", usedPercent: 69, resetAt: 1_784_490_172_000 },
      {
        label: "GPT-5.5-Codex · Week",
        usedPercent: 24,
        resetAt: 1_784_559_648_000,
        accountWide: false,
      },
    ]);
  });

  it("includes a separate code review meter when supplied", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        code_review_rate_limit: {
          primary: {
            limit_window_seconds: 86_400,
            used_percent: 21,
          },
        },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([
      {
        label: "Code review · Day",
        usedPercent: 21,
        resetAt: undefined,
        accountWide: false,
      },
    ]);
  });

  it("labels secondary window as Week when reset cadence clearly exceeds one day", async () => {
    const primaryReset = 1_700_000_000;
    const weeklyLikeSecondaryReset = primaryReset + 5 * 24 * 60 * 60;
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: {
          primary_window: {
            limit_window_seconds: 10_800,
            used_percent: 14,
            reset_at: primaryReset,
          },
          secondary_window: {
            // Observed in production: API reports 24h, but dashboard shows a weekly window.
            limit_window_seconds: 86_400,
            used_percent: 20,
            reset_at: weeklyLikeSecondaryReset,
          },
        },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([
      { label: "3h", usedPercent: 14, resetAt: 1_700_000_000_000 },
      { label: "Week", usedPercent: 20, resetAt: weeklyLikeSecondaryReset * 1000 },
    ]);
  });

  it("labels short secondary windows in hours", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: {
          secondary_window: {
            limit_window_seconds: 21_600,
            used_percent: 11,
          },
        },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([{ label: "6h", usedPercent: 11, resetAt: undefined }]);
  });

  it("builds a balance-only plan when credits exist without a plan type", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        credits: { balance: "7.5" },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.plan).toBe("$7.50");
    expect(result.windows).toEqual([]);
  });

  it("falls back invalid credit strings to a zero balance", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        plan_type: "Plus",
        credits: { balance: "not-a-number" },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.plan).toBe("Plus ($0.00)");
  });
  it("says which limit Codex reports reached, with the full window's reset", async () => {
    // Hawk's case, 23 Nov 2026: "You've hit your usage limit. Try again at Nov 25th, 2026 1:20 PM".
    const weeklyReset = Date.parse("2026-11-25T12:20:00Z") / 1000;
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: { limit_window_seconds: 18_000, used_percent: 40, reset_at: weeklyReset - 100_000 },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 100, reset_at: weeklyReset },
        },
        plan_type: "pro",
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.limitsReached).toEqual([{ label: PROVIDER_LABELS["openai-codex"], resetAt: weeklyReset * 1000 }]);
    expect(result.windows[1]).toMatchObject({ label: "Week", usedPercent: 100, resetAt: weeklyReset * 1000 });
  });

  it("takes a reached limit's reset from its most used window, even below 100%", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: {
          limit_reached: true,
          primary_window: { limit_window_seconds: 18_000, used_percent: 99.6, reset_at: 1_700_000_000 },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 60, reset_at: 1_700_400_000 },
        },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.limitsReached).toEqual([{ label: PROVIDER_LABELS["openai-codex"], resetAt: 1_700_000_000_000 }]);
  });

  it("reports no limit reached when Codex does not say so", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: { limit_reached: false, primary_window: { limit_window_seconds: 18_000, used_percent: 3 } },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.limitsReached).toBeUndefined();
  });

  it("reads a reset given only as seconds from now", async () => {
    const before = Date.now();
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 12, reset_after_seconds: 3600 } },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    const resetAt = result.windows[0]?.resetAt ?? 0;
    expect(resetAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(resetAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  it("never shows a window Codex sent without a used share as 0%", async () => {
    const mockFetch = createProviderUsageFetch(async () =>
      makeResponse(200, {
        rate_limit: {
          primary_window: { limit_window_seconds: 18_000, reset_at: 1_700_000_000 },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 50, reset_at: 1_700_500_000 },
        },
      }),
    );

    const result = await fetchCodexUsage("token", undefined, 5000, mockFetch);
    expect(result.windows).toEqual([{ label: "Week", usedPercent: 50, resetAt: 1_700_500_000_000 }]);
  });
});
