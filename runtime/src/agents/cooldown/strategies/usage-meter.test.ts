import { describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot, UsageWindow } from "../../../infra/provider-usage.types.js";
import type { CooldownContext } from "../types.js";
import {
  isUsageSnapshotBlockedByWindows,
  modelGroupOf,
  usageMeterStrategy,
  usageSnapshotServingModelGroups,
  usageSnapshotShowsAvailableCapacity,
} from "./usage-meter.js";

const NOW = 1_700_000_000_000;
const FIVE_H = NOW + 4 * 60 * 60_000;
const WEEK = NOW + 5 * 24 * 60 * 60_000;

function ctx(
  provider: ProviderUsageSnapshot["provider"],
  windows: UsageWindow[],
  extraUsage?: ProviderUsageSnapshot["extraUsage"],
): CooldownContext {
  const usage: ProviderUsageSnapshot = {
    provider,
    displayName: provider,
    windows,
    ...(extraUsage ? { extraUsage } : {}),
  };
  return { providerId: provider, providerType: provider, now: NOW, usage };
}

const MAXED_WINDOWS: UsageWindow[] = [
  { label: "5h", usedPercent: 100, resetAt: FIVE_H },
  { label: "Week", usedPercent: 100, resetAt: WEEK },
];

describe("usageMeterStrategy", () => {
  it("does not cool down while every window is below 100%", () => {
    expect(
      usageMeterStrategy.evaluate(
        ctx("anthropic", [
          { label: "5h", usedPercent: 80, resetAt: FIVE_H },
          { label: "Week", usedPercent: 40, resetAt: WEEK },
        ]),
      ),
    ).toBeNull();
  });

  it("cools down until the 5h reset when the 5h window is maxed", () => {
    expect(
      usageMeterStrategy.evaluate(
        ctx("anthropic", [
          { label: "5h", usedPercent: 100, resetAt: FIVE_H },
          { label: "Week", usedPercent: 40, resetAt: WEEK },
        ]),
      ),
    ).toEqual({ until: FIVE_H, reason: "5h-limit" });
  });

  it("cools down until the weekly reset when the weekly window is maxed", () => {
    expect(usageMeterStrategy.evaluate(ctx("anthropic", [{ label: "Week", usedPercent: 100, resetAt: WEEK }]))).toEqual(
      { until: WEEK, reason: "weekly-limit" },
    );
  });

  it("picks the latest reset when several windows are maxed", () => {
    expect(
      usageMeterStrategy.evaluate(
        ctx("anthropic", [
          { label: "5h", usedPercent: 100, resetAt: FIVE_H },
          { label: "Week", usedPercent: 100, resetAt: WEEK },
        ]),
      ),
    ).toEqual({ until: WEEK, reason: "weekly-limit" });
  });

  it("works for ChatGPT/Codex windows (Day/Week labels)", () => {
    expect(
      usageMeterStrategy.evaluate(ctx("openai-codex", [{ label: "Day", usedPercent: 100, resetAt: FIVE_H }])),
    ).toEqual({ until: FIVE_H, reason: "day-limit" });
  });

  it("ignores maxed supplemental windows even when they have a reset time", () => {
    expect(
      usageMeterStrategy.evaluate(
        ctx("anthropic", [{ label: "Fable 5", usedPercent: 100, resetAt: WEEK, accountWide: false }]),
      ),
    ).toBeNull();
  });

  it("does not let a full supplemental meter hide available account capacity", () => {
    const usage = ctx("anthropic", [
      { label: "5h", usedPercent: 20, resetAt: FIVE_H },
      { label: "Week", usedPercent: 40, resetAt: WEEK },
      { label: "Fable 5", usedPercent: 100, resetAt: WEEK, accountWide: false },
    ]).usage!;

    expect(usageSnapshotShowsAvailableCapacity(usage, NOW)).toBe(true);
  });

  it("ignores a maxed window whose reset is already in the past", () => {
    expect(
      usageMeterStrategy.evaluate(ctx("anthropic", [{ label: "5h", usedPercent: 100, resetAt: NOW - 1 }])),
    ).toBeNull();
  });

  it("returns null when there is no usage snapshot", () => {
    expect(
      usageMeterStrategy.evaluate({
        providerId: "anthropic",
        providerType: "anthropic",
        now: NOW,
        usage: null,
      }),
    ).toBeNull();
  });
});

/**
 * An Anthropic subscription with extra usage (usage credits) keeps being served
 * past 100%: Claude Code's own banner says so ("You're now using usage
 * credits"), and the windows still read 100% the whole time. Benching that
 * account is the live defect this guards -- the meter must read the credits,
 * not just the windows.
 */
describe("usageMeterStrategy with Anthropic extra usage", () => {
  it("does not cool a maxed account whose extra usage can serve", () => {
    expect(usageMeterStrategy.evaluate(ctx("anthropic", MAXED_WINDOWS, { enabled: true, canServe: true }))).toBeNull();
  });

  it("still cools a maxed account when extra usage cannot pay", () => {
    expect(
      usageMeterStrategy.evaluate(
        ctx("anthropic", MAXED_WINDOWS, { enabled: true, canServe: false, spendLimitReached: true }),
      ),
    ).toEqual({ until: WEEK, reason: "weekly-limit" });
  });

  it("still cools a maxed account when extra usage is switched off", () => {
    expect(usageMeterStrategy.evaluate(ctx("anthropic", MAXED_WINDOWS, { enabled: false, canServe: false }))).toEqual({
      until: WEEK,
      reason: "weekly-limit",
    });
  });

  it("reads capacity as available while extra usage serves a maxed account", () => {
    const usage = ctx("anthropic", MAXED_WINDOWS, { enabled: true, canServe: true }).usage!;

    expect(usageSnapshotShowsAvailableCapacity(usage, NOW)).toBe(true);
  });

  it("reads no capacity from a maxed account whose extra usage cannot serve", () => {
    const usage = ctx("anthropic", MAXED_WINDOWS, { enabled: true, canServe: false }).usage!;

    expect(usageSnapshotShowsAvailableCapacity(usage, NOW)).toBe(false);
  });

  it("needs a readable bounded window even when extra usage can serve", () => {
    const usage = ctx("anthropic", [{ label: "Week", usedPercent: 100 }], {
      enabled: true,
      canServe: true,
    }).usage!;

    expect(usageSnapshotShowsAvailableCapacity(usage, NOW)).toBe(false);
  });

  it("reads no capacity when resting or carrying an explicitly blocked window", () => {
    const resting: ProviderUsageSnapshot = {
      ...ctx("cliproxy", [{ label: "5h", usedPercent: 10, resetAt: FIVE_H }]).usage!,
      resting: { until: FIVE_H, reason: "rate_limit" },
    };
    expect(usageSnapshotShowsAvailableCapacity(resting, NOW)).toBe(false);

    const timedBlocked = ctx("cliproxy", [
      { label: "5h", usedPercent: 10, resetAt: FIVE_H },
      { label: "Claude Code", usedPercent: 40, blocked: true, retryAt: FIVE_H },
    ]).usage!;
    expect(usageSnapshotShowsAvailableCapacity(timedBlocked, NOW)).toBe(false);
  });

  it("still reads capacity past an untimed or model-only block, or a rest that has ended (review-739-billing P1)", () => {
    // CLIProxyAPI's untimed `blocked` means one model is blocked: the account's other models still serve.
    const untimedBlocked = ctx("cliproxy", [
      { label: "5h", usedPercent: 10, resetAt: FIVE_H },
      { label: "Claude Code", usedPercent: 100, blocked: true },
    ]).usage!;
    expect(usageSnapshotShowsAvailableCapacity(untimedBlocked, NOW)).toBe(true);

    const expiredBlock = ctx("cliproxy", [
      { label: "5h", usedPercent: 10, resetAt: FIVE_H },
      { label: "Claude Code", usedPercent: 100, blocked: true, retryAt: NOW - 1 },
    ]).usage!;
    expect(usageSnapshotShowsAvailableCapacity(expiredBlock, NOW)).toBe(true);

    const modelOnly = ctx("cliproxy", [
      { label: "5h", usedPercent: 10, resetAt: FIVE_H },
      { label: "Opus", usedPercent: 100, blocked: true, retryAt: WEEK, accountWide: false },
    ]).usage!;
    expect(usageSnapshotShowsAvailableCapacity(modelOnly, NOW)).toBe(true);

    const restEnded: ProviderUsageSnapshot = {
      ...ctx("cliproxy", [{ label: "5h", usedPercent: 10, resetAt: FIVE_H }]).usage!,
      resting: { until: NOW - 1, reason: "rate_limit" },
    };
    expect(usageSnapshotShowsAvailableCapacity(restEnded, NOW)).toBe(true);
  });
});

describe("usageMeterStrategy with multi-group Antigravity accounts", () => {
  function agSnapshot(status: ProviderUsageSnapshot["status"], windows: UsageWindow[]): ProviderUsageSnapshot {
    return {
      provider: "google-antigravity",
      displayName: "Antigravity",
      profileId: "google-antigravity:via:cliproxy:a2",
      viaLabel: "CLIProxyAPI",
      status,
      windows,
    };
  }

  it("cools until the earliest group recovers when every reported group is blocked", () => {
    const snapshot = agSnapshot("blocked", [
      { label: "Gemini Models · Week", usedPercent: 100, resetAt: WEEK, blocked: true, accountWide: false },
      { label: "Claude and GPT models · 5h", usedPercent: 100, resetAt: FIVE_H, blocked: true, accountWide: false },
    ]);
    expect(
      usageMeterStrategy.evaluate({
        providerId: "google-antigravity",
        providerType: "google-antigravity",
        now: NOW,
        usage: snapshot,
      }),
    ).toEqual({ until: FIVE_H, reason: "5h-limit" });
  });

  it("does not account-wide cool when one group still serves, and does not prematurely prove recovery", () => {
    const partial = agSnapshot("active", [
      { label: "Gemini Models · Week", usedPercent: 100, resetAt: WEEK, blocked: true, accountWide: false },
      { label: "Claude and GPT models · 5h", usedPercent: 20, resetAt: FIVE_H, accountWide: false },
    ]);
    expect(
      usageMeterStrategy.evaluate({
        providerId: "google-antigravity",
        providerType: "google-antigravity",
        now: NOW,
        usage: partial,
      }),
    ).toBeNull();
    // Do not wipe per-model cooldowns while one model group is still blocked.
    expect(usageSnapshotShowsAvailableCapacity(partial, NOW)).toBe(false);
  });

  it("proves recovery once every reported group is active and under 100%", () => {
    const open = agSnapshot("active", [
      { label: "Gemini Models · 5h", usedPercent: 0, resetAt: FIVE_H, accountWide: false },
      { label: "Gemini Models · Week", usedPercent: 45, resetAt: WEEK, accountWide: false },
      { label: "Claude and GPT models · Week", usedPercent: 20, resetAt: WEEK, accountWide: false },
    ]);
    expect(usageSnapshotShowsAvailableCapacity(open, NOW)).toBe(true);
  });
});

describe("model groups of a multi-group meter", () => {
  function agSnapshot(status: ProviderUsageSnapshot["status"], windows: UsageWindow[]): ProviderUsageSnapshot {
    return { provider: "google-antigravity", displayName: "Antigravity", status, windows };
  }
  const geminiServing: UsageWindow = {
    label: "Gemini Models · Week",
    usedPercent: 1,
    resetAt: WEEK,
    accountWide: false,
  };
  const claudeSpent: UsageWindow = {
    label: "Claude and GPT models · Week",
    usedPercent: 100,
    resetAt: WEEK,
    blocked: true,
    accountWide: false,
  };

  it("reads the serving and the spent groups while one group serves", () => {
    expect(usageSnapshotServingModelGroups(agSnapshot("active", [geminiServing, claudeSpent]), NOW)).toEqual({
      serving: ["Gemini Models"],
      spent: ["Claude and GPT models"],
    });
  });

  it("proves nothing when the account reads blocked, every group is spent, or a window is account-wide", () => {
    expect(usageSnapshotServingModelGroups(agSnapshot("blocked", [geminiServing, claudeSpent]), NOW)).toBeNull();
    expect(
      usageSnapshotServingModelGroups(agSnapshot("active", [{ ...geminiServing, usedPercent: 100 }, claudeSpent]), NOW),
    ).toBeNull();
    expect(
      usageSnapshotServingModelGroups(
        agSnapshot("active", [{ label: "Week", usedPercent: 10, resetAt: WEEK }, claudeSpent]),
        NOW,
      ),
    ).toBeNull();
    // A group whose windows have all passed their reset is not yet a reading of capacity.
    expect(
      usageSnapshotServingModelGroups(agSnapshot("active", [{ ...geminiServing, resetAt: NOW - 1 }, claudeSpent]), NOW),
    ).toBeNull();
  });

  it("proves nothing from a stale, errored or not-active reading", () => {
    const windows = [geminiServing, claudeSpent];
    const unproven: ProviderUsageSnapshot[] = [
      { ...agSnapshot("active", windows), stale: true },
      { ...agSnapshot("active", windows), error: "HTTP 500" },
      { ...agSnapshot("active", windows), refreshIssue: { message: "timeout", observedAt: NOW } },
      agSnapshot("needs-sign-in", windows),
      agSnapshot("cooling", windows),
      agSnapshot("disabled", windows),
      agSnapshot("error", windows),
    ];
    for (const snapshot of unproven) {
      expect(usageSnapshotServingModelGroups(snapshot, NOW)).toBeNull();
    }
    // No status reported at all is still a reading.
    expect(usageSnapshotServingModelGroups(agSnapshot(undefined, windows), NOW)).not.toBeNull();
  });

  it("places a model in the one group its family names", () => {
    const groups = ["Gemini Models", "Claude and GPT models"];
    expect(modelGroupOf(groups, "gemini-4-neon-xhigh")).toBe("Gemini Models");
    expect(modelGroupOf(groups, "claude-opus-5-5")).toBe("Claude and GPT models");
    expect(modelGroupOf(groups, "gpt-oss-120b")).toBe("Claude and GPT models");
    expect(modelGroupOf(groups, "orchestrator-neon")).toBeUndefined();
    // A router alias serving another group's family is placed nowhere.
    expect(modelGroupOf(groups, "gemini-claude-opus-4-5-thinking")).toBeUndefined();
    expect(modelGroupOf(["Gemini Models", "Gemini Pro models"], "gemini-4-neon")).toBeUndefined();
    expect(modelGroupOf(groups, "")).toBeUndefined();
  });
});

describe("isUsageSnapshotBlockedByWindows", () => {
  it("ignores stale readings, refreshIssue snapshots, expired windows, and extraUsage.canServe", () => {
    const base: ProviderUsageSnapshot = {
      provider: "kimi",
      displayName: "Kimi Code",
      windows: [{ label: "5h", usedPercent: 100, resetAt: FIVE_H }],
    };
    expect(isUsageSnapshotBlockedByWindows(base, NOW)).toBe(true);
    expect(isUsageSnapshotBlockedByWindows({ ...base, stale: true }, NOW)).toBe(false);
    expect(
      isUsageSnapshotBlockedByWindows({ ...base, refreshIssue: { message: "Timeout", observedAt: NOW } }, NOW),
    ).toBe(false);
    expect(isUsageSnapshotBlockedByWindows({ ...base, extraUsage: { enabled: true, canServe: true } }, NOW)).toBe(
      false,
    );
    expect(
      isUsageSnapshotBlockedByWindows({ ...base, windows: [{ label: "5h", usedPercent: 100, resetAt: NOW }] }, NOW),
    ).toBe(false);
    expect(
      isUsageSnapshotBlockedByWindows(
        { ...base, windows: [{ label: "5h", usedPercent: 80, blocked: true, retryAt: NOW - 1 }] },
        NOW,
      ),
    ).toBe(false);
  });

  it("requires at least two multi-group entries before blocking on accountWide: false windows", () => {
    const singleSupplemental: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      windows: [{ label: "Fable 5", usedPercent: 100, resetAt: WEEK, accountWide: false }],
    };
    const singleGroup: ProviderUsageSnapshot = {
      provider: "google-antigravity",
      displayName: "Google · pc",
      windows: [{ label: "Gemini Models · Week", usedPercent: 100, resetAt: WEEK, accountWide: false, blocked: true }],
    };
    const twoGroupsOneServing: ProviderUsageSnapshot = {
      provider: "google-antigravity",
      displayName: "Google · pc",
      windows: [
        { label: "Gemini Models · Week", usedPercent: 25, resetAt: WEEK, accountWide: false },
        { label: "Claude and GPT models · Week", usedPercent: 100, resetAt: WEEK, accountWide: false, blocked: true },
      ],
    };
    const twoGroupsAllBlocked: ProviderUsageSnapshot = {
      provider: "google-antigravity",
      displayName: "Google · pc",
      windows: [
        { label: "Gemini Models · Week", usedPercent: 100, resetAt: WEEK, accountWide: false, blocked: true },
        { label: "Claude and GPT models · Week", usedPercent: 100, resetAt: WEEK, accountWide: false, blocked: true },
      ],
    };

    expect(isUsageSnapshotBlockedByWindows(singleSupplemental, NOW)).toBe(false);
    expect(isUsageSnapshotBlockedByWindows(singleGroup, NOW)).toBe(false);
    expect(isUsageSnapshotBlockedByWindows(twoGroupsOneServing, NOW)).toBe(false);
    expect(isUsageSnapshotBlockedByWindows(twoGroupsAllBlocked, NOW)).toBe(true);
  });

  it("counts only fresh, non-expired, account-wide limitsReached entries", () => {
    const base: ProviderUsageSnapshot = {
      provider: "openai-codex",
      displayName: "ChatGPT",
      windows: [{ label: "5h", usedPercent: 99, resetAt: FIVE_H }],
    };
    expect(
      isUsageSnapshotBlockedByWindows({ ...base, limitsReached: [{ label: "ChatGPT", resetAt: FIVE_H }] }, NOW),
    ).toBe(true);
    expect(
      isUsageSnapshotBlockedByWindows({ ...base, limitsReached: [{ label: "ChatGPT", resetAt: NOW - 1 }] }, NOW),
    ).toBe(false);
    expect(
      isUsageSnapshotBlockedByWindows({ ...base, limitsReached: [{ label: "Code review", resetAt: WEEK }] }, NOW),
    ).toBe(false);
  });
});
