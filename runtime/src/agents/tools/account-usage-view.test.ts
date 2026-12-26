/**
 * The usage block whoami and providers show for one account: every value the
 * coordinator's snapshot holds, "not reported" where the provider gave none,
 * the reading's age when it is old, the refresh issue beside the last good
 * figures, and nothing secret. Fixture snapshots only.
 */
import { describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { accountUsageView, NOT_REPORTED } from "./account-usage-view.js";

const NOW = Date.parse("2026-11-24T00:00:00Z");
const HOUR = 3_600_000;

function claudePlan(overrides: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot {
  return {
    provider: "anthropic",
    displayName: "Claude",
    profileId: "anthropic:sam",
    accountLabel: "sam@example.com",
    accountId: "org-fixture-0001",
    plan: "Claude Max 20x",
    windows: [
      { label: "5h", usedPercent: 42, resetAt: NOW + 2 * HOUR + 10 * 60_000 },
      { label: "Week", usedPercent: 71, resetAt: NOW + 3 * 24 * HOUR },
      { label: "Fable 5 · Week", usedPercent: 100, resetAt: NOW + 3 * 24 * HOUR, accountWide: false },
    ],
    extraUsage: {
      enabled: true,
      canServe: true,
      usedPercent: 12,
      spendLimitReached: false,
      monthlyLimit: 50,
      usedCredits: 6,
      currency: "USD",
      decimalPlaces: 2,
    },
    lastSuccessAt: NOW - 4 * 60_000,
    observedAt: NOW - 4 * 60_000,
    nextRefreshAt: NOW + 60_000,
    ...overrides,
  };
}

/** A ChatGPT account's reading with a full week: the kind of account a limit reset is for. */
function chatgptPlan(overrides: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot {
  return {
    provider: "openai-codex",
    displayName: "ChatGPT",
    profileId: "openai-codex:sam",
    accountLabel: "sam@example.com",
    plan: "Pro",
    windows: [{ label: "Week", usedPercent: 100, resetAt: NOW + 3 * 24 * HOUR }],
    lastSuccessAt: NOW - 4 * 60_000,
    observedAt: NOW - 4 * 60_000,
    nextRefreshAt: NOW + 60_000,
    ...overrides,
  };
}

describe("account usage view", () => {
  it("shows a Claude plan's 5-hour and weekly windows with used share and reset, and its extra usage", () => {
    const view = accountUsageView(claudePlan(), { now: NOW });
    expect(view.windows[0]).toEqual({
      label: "5h",
      usedPercent: 42,
      usedAmount: NOT_REPORTED,
      limit: NOT_REPORTED,
      resetAt: "2026-11-24T02:10:00.000Z",
      resetsIn: "in 2h 10m",
      accountWide: true,
      full: false,
    });
    expect(view.windows[1]).toMatchObject({ label: "Week", usedPercent: 71, resetsIn: "in 3d", accountWide: true });
    expect(view.windows[2]).toMatchObject({ label: "Fable 5 · Week", full: true, accountWide: false });
    expect(view.extraUsage).toEqual({
      enabled: true,
      canServe: true,
      usedPercent: 12,
      spendLimitReached: false,
      disabledReason: null,
      monthlyLimit: 50,
      usedCredits: 6,
      currency: "USD",
    });
    expect(view.plan).toBe("Claude Max 20x");
    expect(view).toMatchObject({ readAt: "2026-11-23T23:56:00.000Z", age: "4m ago", stale: false });
  });

  it("says not reported, never 0, for every value the provider did not give", () => {
    const view = accountUsageView(
      claudePlan({
        plan: undefined,
        windows: [{ label: "5h", usedPercent: 5 }],
        extraUsage: { enabled: false, canServe: false },
      }),
      { now: NOW },
    );
    expect(view.windows[0]).toMatchObject({ resetAt: NOT_REPORTED, resetsIn: NOT_REPORTED, limit: NOT_REPORTED });
    expect(view.extraUsage).toMatchObject({
      usedPercent: NOT_REPORTED,
      monthlyLimit: NOT_REPORTED,
      usedCredits: NOT_REPORTED,
      currency: NOT_REPORTED,
      spendLimitReached: NOT_REPORTED,
    });
    expect(view.balance).toBe(NOT_REPORTED);
    expect(view.plan).toBe(NOT_REPORTED);
    expect(accountUsageView(claudePlan({ extraUsage: undefined }), { now: NOW }).extraUsage).toBe(NOT_REPORTED);
  });

  it("says a stale reading's age, whether the coordinator marked it or it is simply old", () => {
    const marked = accountUsageView(claudePlan({ stale: true, lastSuccessAt: NOW - 10 * 60_000 }), { now: NOW });
    expect(marked.stale).toBe(true);
    expect(marked.freshness).toBe("Stale: these figures were read 10m ago and may have moved since.");

    const old = accountUsageView(claudePlan({ lastSuccessAt: NOW - 3 * HOUR }), { now: NOW });
    expect(old).toMatchObject({ stale: true, age: "3h ago" });
    expect(old.freshness).toContain("3h ago");

    const never = accountUsageView(claudePlan({ lastSuccessAt: undefined, windows: [] }), { now: NOW });
    expect(never).toMatchObject({ readAt: null, age: null, freshness: "Not read successfully yet." });
  });

  it("shows the latest refresh issue beside the last good figures, not instead of them", () => {
    const view = accountUsageView(
      claudePlan({
        stale: true,
        refreshIssue: { message: "HTTP 429: rate limited", observedAt: NOW - 60_000, retryAt: NOW + 15 * 60_000 },
      }),
      { now: NOW },
    );
    expect(view.windows).toHaveLength(3);
    expect(view.refreshIssue).toEqual({
      message: "HTTP 429: rate limited",
      observedAt: "2026-11-23T23:59:00.000Z",
      retryAt: "2026-11-24T00:15:00.000Z",
    });
  });

  it("shows a limit the provider says is reached, and the account's cooldown", () => {
    const view = accountUsageView(
      {
        provider: "openai-codex",
        displayName: "ChatGPT subscription",
        windows: [{ label: "Week", usedPercent: 100, resetAt: NOW + 37 * HOUR }],
        limitsReached: [{ label: "ChatGPT subscription", resetAt: NOW + 37 * HOUR }],
        lastSuccessAt: NOW,
      },
      { now: NOW, cooldown: { until: NOW + 37 * HOUR, reason: "usage-meter" } },
    );
    expect(view.limitsReached).toEqual([
      { label: "ChatGPT subscription", resetAt: "2026-11-25T13:00:00.000Z", resetsIn: "in 1d 13h" },
    ]);
    expect(view.cooldown).toEqual({ until: "2026-11-25T13:00:00.000Z", untilIn: "in 1d 13h", reason: "usage-meter" });
    expect(accountUsageView(claudePlan(), { now: NOW, cooldown: { until: NOW - 1 } }).cooldown).toBeNull();
  });

  it("shows the limit resets the provider granted, why one can't be used yet, and none that has expired", () => {
    const view = accountUsageView(
      chatgptPlan({
        limitResets: {
          count: 3,
          use: "link",
          linkUrl: "https://chatgpt.com/settings/usage",
          resets: [
            { id: "old", expiresAt: NOW - 1, left: 1, refills: ["Week"], usableNow: true },
            { id: "full", label: "Full reset", expiresAt: NOW + 2 * HOUR, left: 1, refills: ["Week"], usableNow: true },
            { id: "later", left: 1, refills: [], usableNow: false, reason: "not_at_limit" },
          ],
          readAt: NOW,
        },
      }),
      { now: NOW },
    );
    expect(view.limitResets).toEqual({
      available: 2,
      usedAt: "https://chatgpt.com/settings/usage",
      resets: [
        {
          id: "full",
          label: "Full reset",
          left: 1,
          refills: ["Week"],
          expiresAt: "2026-11-24T02:00:00.000Z",
          expiresIn: "in 2h",
          usableNow: true,
          whyNot: null,
        },
        {
          id: "later",
          label: NOT_REPORTED,
          left: 1,
          refills: NOT_REPORTED,
          expiresAt: NOT_REPORTED,
          expiresIn: NOT_REPORTED,
          usableNow: false,
          whyNot: "The provider allows it only once one of the account's limits is full.",
        },
      ],
    });
    expect(accountUsageView(chatgptPlan(), { now: NOW }).limitResets).toBe(NOT_REPORTED);
    const usable = chatgptPlan({
      limitResets: {
        count: 1,
        use: "arc",
        resets: [{ id: "full", left: 1, refills: [], usableNow: true }],
        readAt: NOW,
      },
    });
    expect(accountUsageView(usable, { now: NOW }).limitResets).toMatchObject({
      usedAt: expect.stringContaining("action=use_reset"),
    });
  });

  it("leaks no token, account id or long response body", () => {
    const token = "sk-ant-oat01-FIXTUREabcdefghijklmnopqrstuvwxyz0123456789"; // secret-scan-ok: a fake fixture token
    const view = accountUsageView(
      claudePlan({
        error: `HTTP 401: Authorization: Bearer ${token}`,
        refreshIssue: { message: `upstream said ${token} ${"x".repeat(2000)}`, observedAt: NOW },
      }),
      { now: NOW },
    );
    const text = JSON.stringify(view);
    expect(text).not.toContain(token);
    expect(text).not.toContain("FIXTUREabcdef");
    expect(text).not.toContain("org-fixture-0001");
    expect(text).not.toContain("sam@example.com");
    expect(view.refreshIssue?.message.length).toBeLessThanOrEqual(301);
  });
});
