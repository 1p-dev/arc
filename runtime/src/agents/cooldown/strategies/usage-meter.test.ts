import { describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot, UsageWindow } from "../../../infra/provider-usage.types.js";
import type { CooldownContext } from "../types.js";
import { usageMeterStrategy, usageSnapshotShowsAvailableCapacity } from "./usage-meter.js";

const NOW = 1_700_000_000_000;
const FIVE_H = NOW + 4 * 60 * 60_000;
const WEEK = NOW + 5 * 24 * 60 * 60_000;

function ctx(provider: ProviderUsageSnapshot["provider"], windows: UsageWindow[]): CooldownContext {
  const usage: ProviderUsageSnapshot = { provider, displayName: provider, windows };
  return { providerId: provider, providerType: provider, now: NOW, usage };
}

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
    expect(
      usageMeterStrategy.evaluate(
        ctx("anthropic", [{ label: "Week", usedPercent: 100, resetAt: WEEK }]),
      ),
    ).toEqual({ until: WEEK, reason: "weekly-limit" });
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
      usageMeterStrategy.evaluate(
        ctx("openai-codex", [{ label: "Day", usedPercent: 100, resetAt: FIVE_H }]),
      ),
    ).toEqual({ until: FIVE_H, reason: "day-limit" });
  });

  it("ignores maxed supplemental windows even when they have a reset time", () => {
    expect(
      usageMeterStrategy.evaluate(
        ctx("anthropic", [
          { label: "Fable 5", usedPercent: 100, resetAt: WEEK, accountWide: false },
        ]),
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
      usageMeterStrategy.evaluate(
        ctx("anthropic", [{ label: "5h", usedPercent: 100, resetAt: NOW - 1 }]),
      ),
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
