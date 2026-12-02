import { describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot, UsageWindow } from "../../infra/provider-usage.types.js";
import {
  decidePlayerOnePlanUsageNotice,
  maybeNotifyPlayerOnePlanUsage,
  playerOnePlanUsageNoticeText,
  type PlayerOnePlanUsageNoticeDeps,
} from "./player-one-plan-usage-notice.js";

// A3: the running-low notice of a Player One AI plan. One notice per window cycle, when the tightest window's share
// passes the plan's warning share (default 80), read from the usage snapshot Arc already holds.

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const RESET = NOW + 3 * 24 * 3_600_000;
const NEXT_RESET = RESET + 7 * 24 * 3_600_000;
const PLAN = "player-one-provider:plan-trial";

function window(label: string, usedPercent: number, extra: Partial<UsageWindow> = {}): UsageWindow {
  return { label, usedPercent, resetAt: RESET, ...extra };
}

function snapshot(windows: UsageWindow[], profileId = PLAN): ProviderUsageSnapshot {
  return { provider: "player-one-provider", displayName: "Player One", windows, profileId };
}

describe("deciding the running-low notice", () => {
  it("tells once the tightest window passes the default 80%", () => {
    const notice = decidePlayerOnePlanUsageNotice({
      snapshot: snapshot([window("daily", 40), window("weekly", 81)]),
      warnAtPercent: 80,
      told: [],
    });
    expect(notice).toMatchObject({ cycle: `weekly@${RESET}`, usedPercent: 81 });
  });

  it("says nothing below the share, and uses the plan's own share", () => {
    expect(
      decidePlayerOnePlanUsageNotice({ snapshot: snapshot([window("weekly", 79)]), warnAtPercent: 80, told: [] }),
    ).toBeUndefined();
    expect(
      decidePlayerOnePlanUsageNotice({ snapshot: snapshot([window("weekly", 79)]), warnAtPercent: 75, told: [] }),
    ).toMatchObject({ usedPercent: 79 });
  });

  it("says nothing again in the same cycle, and tells again in the window's next cycle", () => {
    const told = [`weekly@${RESET}`];
    expect(
      decidePlayerOnePlanUsageNotice({ snapshot: snapshot([window("weekly", 90)]), warnAtPercent: 80, told }),
    ).toBeUndefined();
    expect(
      decidePlayerOnePlanUsageNotice({
        snapshot: snapshot([window("weekly", 85, { resetAt: NEXT_RESET })]),
        warnAtPercent: 80,
        told,
      }),
    ).toMatchObject({ cycle: `weekly@${NEXT_RESET}` });
  });

  it("leaves a used-up window to the used-up card, and ignores windows that do not cover the account", () => {
    expect(
      decidePlayerOnePlanUsageNotice({ snapshot: snapshot([window("weekly", 100)]), warnAtPercent: 80, told: [] }),
    ).toBeUndefined();
    expect(
      decidePlayerOnePlanUsageNotice({
        snapshot: snapshot([window("weekly", 95, { blocked: true })]),
        warnAtPercent: 80,
        told: [],
      }),
    ).toBeUndefined();
    expect(
      decidePlayerOnePlanUsageNotice({
        snapshot: snapshot([window("one model", 95, { accountWide: false })]),
        warnAtPercent: 80,
        told: [],
      }),
    ).toBeUndefined();
    expect(decidePlayerOnePlanUsageNotice({ snapshot: undefined, warnAtPercent: 80, told: [] })).toBeUndefined();
  });

  it("ignores cached windows whose reset time has already passed (resetAt <= now)", () => {
    expect(
      decidePlayerOnePlanUsageNotice({
        snapshot: snapshot([window("weekly", 85, { resetAt: NOW })]),
        warnAtPercent: 80,
        told: [],
        now: NOW,
      }),
    ).toBeUndefined();
    expect(
      decidePlayerOnePlanUsageNotice({
        snapshot: snapshot([window("weekly", 85, { resetAt: NOW - 1_000 })]),
        warnAtPercent: 80,
        told: [],
        now: NOW,
      }),
    ).toBeUndefined();
    // An active window alongside an expired one still fires.
    expect(
      decidePlayerOnePlanUsageNotice({
        snapshot: snapshot([window("daily", 95, { resetAt: NOW - 1_000 }), window("weekly", 82, { resetAt: RESET })]),
        warnAtPercent: 80,
        told: [],
        now: NOW,
      }),
    ).toMatchObject({ cycle: `weekly@${RESET}`, usedPercent: 82 });
  });
});

describe("telling the chat", () => {
  function deps(overrides: Partial<PlayerOnePlanUsageNoticeDeps> = {}) {
    const told: string[] = [];
    const base = {
      now: () => NOW,
      snapshots: vi.fn(() => [snapshot([window("weekly", 82)]), snapshot([window("weekly", 99)], "other:default")]),
      plan: vi.fn(() => ({ told: [...told] })),
      record: vi.fn((_planId: string, cycle: string) => {
        if (told.includes(cycle)) {
          return false;
        }
        told.push(cycle);
        return true;
      }),
      deliver: vi.fn(async () => "appended" as const),
      ...overrides,
    };
    return base;
  }

  it("sends one passive usage-notice for the plan's own snapshot, records the cycle, and not a second time", async () => {
    const d = deps();
    const first = await maybeNotifyPlayerOnePlanUsage({ sessionKey: "agent:main:chat", profileId: PLAN }, d);
    expect(first).toMatchObject({ usedPercent: 82 });
    expect(d.record).toHaveBeenCalledWith("trial", `weekly@${RESET}`);
    expect(d.deliver).toHaveBeenCalledTimes(1);
    expect(vi.mocked(d.deliver).mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:chat",
      type: "usage-notice",
      severity: "warn",
      idempotencyKey: `player-one-plan-usage:trial:weekly@${RESET}`,
      data: { provider: "player-one-provider", planId: "trial", usedPercent: 82, window: "weekly" },
    });
    expect(String(vi.mocked(d.deliver).mock.calls[0]?.[0]?.text)).toContain("82%");

    expect(await maybeNotifyPlayerOnePlanUsage({ sessionKey: "agent:main:other", profileId: PLAN }, d)).toBeUndefined();
    expect(d.deliver).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for an account that is not a plan account, or with no plan check marker", async () => {
    const d = deps();
    expect(
      await maybeNotifyPlayerOnePlanUsage({ sessionKey: "s", profileId: "player-one-provider:default" }, d),
    ).toBeUndefined();
    const none = deps({ plan: vi.fn(() => undefined) });
    expect(await maybeNotifyPlayerOnePlanUsage({ sessionKey: "s", profileId: PLAN }, none)).toBeUndefined();
    expect(d.deliver).not.toHaveBeenCalled();
    expect(none.deliver).not.toHaveBeenCalled();
  });

  it("never throws when delivery fails", async () => {
    const d = deps({ deliver: vi.fn(async () => Promise.reject(new Error("no lane"))) });
    await expect(maybeNotifyPlayerOnePlanUsage({ sessionKey: "s", profileId: PLAN }, d)).resolves.toBeUndefined();
  });

  it("does not send a notice when the only cached window above threshold has already reset", async () => {
    const d = deps({
      snapshots: vi.fn(() => [snapshot([window("weekly", 88, { resetAt: NOW - 60_000 })])]),
    });
    expect(await maybeNotifyPlayerOnePlanUsage({ sessionKey: "agent:main:chat", profileId: PLAN }, d)).toBeUndefined();
    expect(d.deliver).not.toHaveBeenCalled();
  });

  it("does not repeat the word allowance when the provider's window label already ends with it", () => {
    const text = playerOnePlanUsageNoticeText({
      cycle: `Trial allowance@open`,
      usedPercent: 80,
      window: { label: "Trial allowance", usedPercent: 80 },
    });
    expect(text).toBe("Player One AI: 80% of this plan's Trial allowance is used.");
  });
});
