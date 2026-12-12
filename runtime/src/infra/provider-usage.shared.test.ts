import { afterEach, describe, expect, it, vi } from "vitest";
import { clampPercent, didUsageShowResetOrTierChange, resolveUsageProviderId } from "./provider-usage.shared.js";

describe("provider-usage.shared", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    { value: "z-ai", expected: "zai" },
    { value: "kimi-code", expected: "kimi" },
    { value: "KIMI-CODING", expected: "kimi" },
    { value: "moonshot", expected: "moonshot" },
    { value: " GOOGLE-GEMINI-CLI ", expected: "google-gemini-cli" },
    { value: "unknown-provider", expected: undefined },
    { value: undefined, expected: undefined },
    { value: null, expected: undefined },
  ])("normalizes provider ids for %j", ({ value, expected }) => {
    expect(resolveUsageProviderId(value)).toBe(expected);
  });

  it.each([
    { value: -5, expected: 0 },
    { value: 42, expected: 42 },
    { value: 120, expected: 100 },
    { value: Number.NaN, expected: 0 },
    { value: Number.POSITIVE_INFINITY, expected: 0 },
  ])("clamps usage percents for %j", ({ value, expected }) => {
    expect(clampPercent(value)).toBe(expected);
  });

  it("detects usage resets, window rollovers, capacity jumps, extra-usage toggles, and tier changes", () => {
    const tReset = Date.parse("2026-12-11T15:00:00Z");
    // No previous snapshot -> false
    expect(didUsageShowResetOrTierChange(undefined, { windows: [{ label: "5h", usedPercent: 0 }] })).toBe(false);
    // Normal growth within the same window -> false
    expect(
      didUsageShowResetOrTierChange(
        { windows: [{ label: "5h", usedPercent: 18, resetAt: tReset }] },
        { windows: [{ label: "5h", usedPercent: 27, resetAt: tReset }] },
      ),
    ).toBe(false);
    // Modest dip with identical resetAt (no reset, not a 4x capacity jump) -> false
    expect(
      didUsageShowResetOrTierChange(
        { windows: [{ label: "5h", usedPercent: 22, resetAt: tReset }] },
        { windows: [{ label: "5h", usedPercent: 10, resetAt: tReset }] },
      ),
    ).toBe(false);
    // Explicit reset to 0% (upgrade reset: 5h/Week drop to 0%/0%) -> true
    expect(
      didUsageShowResetOrTierChange(
        {
          windows: [
            { label: "5h", usedPercent: 45, resetAt: tReset },
            { label: "Week", usedPercent: 60, resetAt: tReset + 86_400_000 },
          ],
        },
        {
          windows: [
            { label: "5h", usedPercent: 0 },
            { label: "Week", usedPercent: 0 },
          ],
        },
      ),
    ).toBe(true);
    // Reset timestamp shifted materially (new 5h window cycle) -> true
    expect(
      didUsageShowResetOrTierChange(
        { windows: [{ label: "5h", usedPercent: 10, resetAt: tReset }] },
        { windows: [{ label: "5h", usedPercent: 12, resetAt: tReset + 5 * 3_600_000 }] },
      ),
    ).toBe(true);
    // Sharp mid-window capacity jump (e.g. Max 5x 80% -> Max 20x 20%) -> true
    expect(
      didUsageShowResetOrTierChange(
        { windows: [{ label: "5h", usedPercent: 80, resetAt: tReset }] },
        { windows: [{ label: "5h", usedPercent: 20, resetAt: tReset }] },
      ),
    ).toBe(true);
    // Extra usage enabled toggled -> true
    expect(
      didUsageShowResetOrTierChange(
        { windows: [{ label: "5h", usedPercent: 10, resetAt: tReset }], extraUsage: { enabled: false } },
        { windows: [{ label: "5h", usedPercent: 10, resetAt: tReset }], extraUsage: { enabled: true } },
      ),
    ).toBe(true);
    // Explicit plan label change -> true
    expect(
      didUsageShowResetOrTierChange({ windows: [], plan: "Claude Max 5x" }, { windows: [], plan: "Claude Max 20x" }),
    ).toBe(true);
  });
});
