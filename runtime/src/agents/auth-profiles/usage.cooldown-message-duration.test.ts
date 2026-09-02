// The failover sentence an operator reads when every account of a provider is
// usage-limited, pinned on the bytes.
//
// It used to carry its own duration renderer (`formatApproxDelay`, rounding
// days) while the trace card carried another (hours only) and the UI meter a
// third (flooring days). On mai, 2026-08-31, one 571.56-hour window was
// therefore described as "about 24 days" here and "about 572 hours to go" on
// the card. Both now read the canon owner, so the same instant gets the same
// words wherever it is shown.

import { describe, expect, it } from "vitest";
import { formatUsageCooldownMessage } from "./usage.js";

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

function message(msFromNow: number, count: number): string | null {
  const cooldowns = Array.from({ length: count }, (_, index) => ({
    profileId: `openai-codex:D${index + 1}`,
    accountLabel: `D${index + 1}`,
    // Soonest first, as listActiveUsageCooldowns returns them.
    until: NOW + msFromNow + index * HOUR,
    reason: "weekly-limit",
  }));
  return formatUsageCooldownMessage({ providerLabel: "ChatGPT", cooldowns, now: NOW });
}

describe("formatUsageCooldownMessage duration wording", () => {
  // The live case. Was "about 24 days"; the card said "about 572 hours to go"
  // about the same instant. Both are now "about 23 days".
  it("says days, agreeing with the trace card, for the live 571.56h span", () => {
    expect(message(Math.round(571.56 * HOUR), 3)).toBe(
      "All 3 ChatGPT accounts (D1, D2, D3) hit their usage limits; the first is usable again " +
        "in about 23 days (17:46 UTC).",
    );
  });

  it("keeps the single-account sentence intact", () => {
    expect(message(25 * 60 * 1000, 1)).toBe(
      "Your ChatGPT account (D1) hit its weekly usage limit; it is usable again in about " +
        "25 minutes (22:38 UTC).",
    );
  });

  // The one place the rule shows a second unit: inside the final day.
  it("names hours only inside the final day", () => {
    expect(message(25 * HOUR, 1)).toContain("usable again in about a day and 1 hour");
    expect(message(48 * HOUR, 1)).toContain("usable again in about 2 days");
  });

  it("returns null when nothing is cooled (control)", () => {
    expect(formatUsageCooldownMessage({ providerLabel: "ChatGPT", cooldowns: [], now: NOW })).toBe(
      null,
    );
  });
});
