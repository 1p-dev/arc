// The vocabulary that tells a PROVIDER-STATED usage window from a floor we
// inferred ourselves, and the parity guard that keeps the reader honest.
//
// The predicate is only ever right because of what the two producers write at
// mark time. So this file does not assert on hand-typed strings alone: it drives
// the real strategies and classifies their real output. If someone adds a third
// strategy, or renames a reason, the parity cases below are what notices --
// nothing else in the ladder reads both sides.

import { describe, expect, it } from "vitest";
import { genericStrategy } from "../agents/cooldown/strategies/generic.js";
import { usageMeterStrategy } from "../agents/cooldown/strategies/usage-meter.js";
import type { ProviderUsageSnapshot } from "../infra/provider-usage.types.js";
import {
  BURST_USAGE_COOLDOWN_REASON,
  isProviderStatedUsageCooldownActive,
  isProviderStatedUsageWindowReason,
} from "./availability.js";

const NOW = 1_700_000_000_000;

function maxedWindow(label: string, resetAt: number): ProviderUsageSnapshot {
  return {
    windows: [{ label, usedPercent: 100, resetAt, accountWide: true }],
  } as unknown as ProviderUsageSnapshot;
}

describe("isProviderStatedUsageWindowReason", () => {
  it("accepts the meter strategy's window reasons", () => {
    for (const reason of ["weekly-limit", "5h-limit", "day-limit", "usage-limit"]) {
      expect(isProviderStatedUsageWindowReason(reason)).toBe(true);
    }
  });

  it("rejects the generic strategy's inferred burst floor", () => {
    expect(isProviderStatedUsageWindowReason(BURST_USAGE_COOLDOWN_REASON)).toBe(false);
  });

  // Fails open: every caller uses this to decide whether to SKIP work, so an
  // unrecorded reason must keep the existing behaviour rather than invent one.
  it("rejects unknown, empty and absent reasons", () => {
    for (const reason of [undefined, "", "   ", "rate_limit", "cooling", "limit"]) {
      expect(isProviderStatedUsageWindowReason(reason)).toBe(false);
    }
  });

  it("is case- and whitespace-insensitive on the recorded string", () => {
    expect(isProviderStatedUsageWindowReason("  Weekly-Limit ")).toBe(true);
    expect(isProviderStatedUsageWindowReason(" Rate-Limit-Burst ")).toBe(false);
  });
});

describe("parity with the strategies that write the reason", () => {
  it("classifies what usage-meter actually produces as provider-stated", () => {
    for (const label of ["week", "weekly", "5h", "day"]) {
      const decision = usageMeterStrategy.evaluate({
        providerId: "openai-codex",
        providerType: "openai-codex",
        now: NOW,
        usage: maxedWindow(label, NOW + 60_000),
      });
      expect(decision, `no decision for a maxed "${label}" window`).not.toBeNull();
      expect(isProviderStatedUsageWindowReason(decision?.reason)).toBe(true);
    }
  });

  it("classifies what generic actually produces as NOT provider-stated", () => {
    const decision = genericStrategy.evaluate({
      providerId: "openai",
      providerType: "openai",
      now: NOW,
      rateLimitEvents: [{ at: NOW - 3_000 }, { at: NOW - 2_000 }, { at: NOW - 1_000 }],
    });
    expect(decision).not.toBeNull();
    expect(decision?.reason).toBe(BURST_USAGE_COOLDOWN_REASON);
    expect(isProviderStatedUsageWindowReason(decision?.reason)).toBe(false);
  });
});

describe("isProviderStatedUsageCooldownActive", () => {
  it("needs BOTH an active window and a provider-stated reason", () => {
    const future = NOW + 60_000;
    expect(
      isProviderStatedUsageCooldownActive(
        { usageCooldownUntil: future, usageCooldownReason: "weekly-limit" },
        NOW,
      ),
    ).toBe(true);
    // Right reason, window already reset.
    expect(
      isProviderStatedUsageCooldownActive(
        { usageCooldownUntil: NOW - 1, usageCooldownReason: "weekly-limit" },
        NOW,
      ),
    ).toBe(false);
    // Active window, inferred reason.
    expect(
      isProviderStatedUsageCooldownActive(
        { usageCooldownUntil: future, usageCooldownReason: BURST_USAGE_COOLDOWN_REASON },
        NOW,
      ),
    ).toBe(false);
    expect(isProviderStatedUsageCooldownActive(undefined, NOW)).toBe(false);
  });
});
