import { describe, expect, it } from "vitest";
import { formatContextUsageShort, formatTokenCount } from "./status.js";

/**
 * Operator's confirmed bug on ai.host.example.com (2026-08-21): the context dialog
 * divided a count measured on Opus 5 by the override model's window and showed
 * 100%. The /status and /compact lines divide `totalTokens` by the session
 * entry's `contextTokens`; both are written by the SAME usage snapshot (the
 * producers stamp contextTokens and usageModel together, and a model switch
 * deletes contextTokens), so this divider reads the measured model's window by
 * construction. Pinned with the operator's store shape so a producer change
 * that breaks that pairing shows up here.
 */
describe("formatContextUsageShort: the channel status line divides by the recorded (measured) window", () => {
  it("operator's store shape: 637,601 measured on Opus 5 over its recorded 1,000,000 window -> 64%, not 100%", () => {
    const line = formatContextUsageShort(637_601, 1_000_000);
    expect(line).toBe(`Context ${formatTokenCount(637_601)}/${formatTokenCount(1_000_000)} (64%)`);
    expect(line).not.toContain("(100%)");
  });

  it("a switch that deleted the recorded window leaves the ratio out, never a guess", () => {
    expect(formatContextUsageShort(637_601, null)).toBe(`Context ${formatTokenCount(637_601)}/?`);
  });
});
