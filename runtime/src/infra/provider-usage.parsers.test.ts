import { describe, expect, it } from "vitest";
import { parseClaudeUsagePayload, parseCodexUsagePayload } from "./provider-usage.parsers.js";
import { PROVIDER_LABELS } from "./provider-usage.shared.js";

describe("parseClaudeUsagePayload", () => {
  it("parses 5h, Week, scoped limits, legacy weekly buckets without duplicates, and extra usage", () => {
    const fiveHourReset = "2026-12-02T03:00:00Z";
    const weekReset = "2026-12-08T00:00:00Z";
    const parsed = parseClaudeUsagePayload({
      five_hour: { utilization: 24, resets_at: fiveHourReset },
      seven_day: { utilization: 61, resets_at: weekReset },
      limits: [
        {
          kind: "weekly_scoped",
          scope: { model: { display_name: "Sonnet" } },
          percent: 33,
          resets_at: weekReset,
        },
        {
          kind: "weekly_scoped",
          scope: { model: { display_name: "fable" } },
          percent: 12,
          resets_at: weekReset,
        },
      ],
      seven_day_sonnet: { utilization: 99 },
      seven_day_opus: { utilization: 45 },
      extra_usage: {
        is_enabled: true,
        monthly_limit: 5000,
        used_credits: 1250,
        utilization: 25,
        currency: "USD",
        decimal_places: 2,
        spend_limit_reached: false,
      },
    });

    expect(parsed.windows).toEqual([
      { label: "5h", usedPercent: 24, resetAt: Date.parse(fiveHourReset) },
      { label: "Week", usedPercent: 61, resetAt: Date.parse(weekReset) },
      { label: "Sonnet", usedPercent: 33, accountWide: false, resetAt: Date.parse(weekReset) },
      { label: "Fable 5", usedPercent: 12, accountWide: false, resetAt: Date.parse(weekReset) },
      { label: "Opus", usedPercent: 45, accountWide: false },
    ]);
    expect(parsed.extraUsage).toEqual({
      enabled: true,
      canServe: true,
      spendLimitReached: false,
      usedPercent: 25,
      monthlyLimit: 50,
      usedCredits: 12.5,
      currency: "USD",
      decimalPlaces: 2,
    });
  });

  it("handles malformed non-object payloads safely", () => {
    expect(parseClaudeUsagePayload(null)).toEqual({ windows: [] });
    expect(parseClaudeUsagePayload("bad")).toEqual({ windows: [] });
    expect(parseClaudeUsagePayload([])).toEqual({ windows: [] });
  });

  it("leaves extraUsage unreported when extra_usage.is_enabled is absent or non-boolean", () => {
    expect(
      parseClaudeUsagePayload({
        five_hour: { utilization: 10 },
        extra_usage: { monthly_limit: 5000 },
      }).extraUsage,
    ).toBeUndefined();
    expect(
      parseClaudeUsagePayload({
        five_hour: { utilization: 10 },
        extra_usage: { is_enabled: "true" as unknown as boolean },
      }).extraUsage,
    ).toBeUndefined();
  });
});

describe("parseCodexUsagePayload", () => {
  it("parses primary, secondary, additional limits (dropping Spark), plan balance, and limitsReached", () => {
    const now = Date.parse("2026-12-01T22:00:00Z");
    const parsed = parseCodexUsagePayload(
      {
        rate_limit: {
          primary: { limit_window_seconds: 18_000, used_percent: 100, reset_after_seconds: 3600 },
          secondary: { limit_window_seconds: 604_800, used_percent: 42, reset_at: 1_796_600_000 },
          limit_reached: true,
        },
        additional_rate_limits: [
          {
            limit_name: "GPT-5.3-Codex-Spark",
            rate_limit: { primary: { limit_window_seconds: 604_800, used_percent: 80 } },
          },
          {
            limit_name: "GPT-5.5-Codex",
            rate_limit: { primary: { limit_window_seconds: 604_800, used_percent: 15, reset_at: 1_796_600_000 } },
          },
        ],
        plan_type: "plus",
        credits: { balance: "8.5" },
      },
      now,
    );

    expect(parsed).toEqual({
      plan: "plus ($8.50)",
      windows: [
        { label: "5h", usedPercent: 100, resetAt: now + 3_600_000 },
        { label: "Week", usedPercent: 42, resetAt: 1_796_600_000_000 },
        { label: "GPT-5.5-Codex · Week", usedPercent: 15, resetAt: 1_796_600_000_000, accountWide: false },
      ],
      extraUsage: {
        enabled: true,
        canServe: true,
        spendLimitReached: false,
        currency: "USD",
        decimalPlaces: 2,
      },
      limitsReached: [{ label: PROVIDER_LABELS["openai-codex"], resetAt: now + 3_600_000 }],
    });
  });

  it("handles malformed non-object payloads safely", () => {
    expect(parseCodexUsagePayload(null)).toEqual({ windows: [] });
    expect(parseCodexUsagePayload(42)).toEqual({ windows: [] });
  });
});
