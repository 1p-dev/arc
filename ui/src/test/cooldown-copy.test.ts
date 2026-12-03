import { describe, expect, it } from "vitest";
import { cooldownSentence, cooldownToastCopy, describeCooldownReason } from "@/lib/cooldown-copy";

// "Back in 3 hours" is said only while the account is back on the same local day; past local midnight the product says
// "Back tomorrow at ..." (formatRelativeInstant). A UTC noon is 21:00 at UTC+9 and tomorrow 02:00 at UTC+14, so the
// "now" of these cases is 09:00 on the machine's own calendar, which keeps every case below it on one local day in any
// time zone. `cooldownSentence` takes its clock as an argument, so nothing needs freezing.
const NOW = new Date(2026, 10, 17, 9, 0, 0).getTime();
const MIN = 60_000;

describe("the operator's words for a cooldown", () => {
  it("turns the runtime's codes into plain words", () => {
    expect(describeCooldownReason("weekly-limit")).toBe("weekly usage limit reached");
    expect(describeCooldownReason("5h-limit")).toBe("5h usage limit reached");
    expect(describeCooldownReason("rate-limit-burst")).toBe("rate limited repeatedly");
    expect(describeCooldownReason("rate-limit")).toBe("rate limited repeatedly");
  });

  it("says it as one sentence with when the account is back, and never prints the code", () => {
    const line = cooldownSentence("weekly-limit", NOW + 3 * 60 * MIN, NOW);
    expect(line).toBe("Weekly usage limit reached. Back in 3 hours.");
    expect(line).not.toContain("weekly-limit");
    expect(cooldownSentence("rate-limit-burst", NOW + 9 * MIN, NOW)).toBe("Rate limited repeatedly. Back in 9 minutes.");
  });

  it("says Cooling when it has no reason, and any moment when the time has come", () => {
    expect(cooldownSentence(undefined, NOW + 3 * 60 * MIN, NOW)).toBe("Cooling. Back in 3 hours.");
    expect(cooldownSentence("weekly-limit", NOW - MIN, NOW)).toBe("Weekly usage limit reached. Back any moment.");
  });

  it("formats a used-up Player One AI plan toast without internal provider id or a false Back around time", () => {
    const THIRTY_ONE_DAYS = 31 * 24 * 60 * MIN;
    const toast = cooldownToastCopy(
      {
        profileId: "player-one-provider:plan-free-trial",
        provider: "player-one-provider",
        label: "Player One · Free trial",
        until: NOW + THIRTY_ONE_DAYS,
        reason: "plan-limit",
      },
      NOW,
    );
    expect(toast).toEqual({
      title: "Player One · Free trial paused",
      description: "Plan allowance used up.",
    });
    expect(toast.title).not.toContain("player-one-provider");
    expect(toast.description).not.toMatch(/back/i);

    const fallbackLabel = cooldownToastCopy(
      {
        profileId: "player-one-provider:plan-free-trial",
        provider: "player-one-provider",
        label: "plan-free-trial",
        until: NOW + THIRTY_ONE_DAYS,
        reason: "plan-limit",
      },
      NOW,
    );
    expect(fallbackLabel).toEqual({
      title: "Player One AI paused",
      description: "Plan allowance used up.",
    });
  });

  it("uses providerDisplayName and relative cooldown sentence for non-plan providers", () => {
    const keyed = cooldownToastCopy(
      {
        profileId: "player-one-provider:default",
        provider: "player-one-provider",
        label: "default",
        until: NOW + 2 * 60 * MIN,
        reason: "weekly-limit",
      },
      NOW,
    );
    expect(keyed).toEqual({
      title: "Player One Provider (default) paused",
      description: "Weekly usage limit reached. Back in 2 hours.",
    });

    const claude = cooldownToastCopy(
      {
        profileId: "anthropic:work",
        provider: "anthropic",
        label: "work",
        until: NOW + 3 * 60 * MIN,
        reason: "weekly-limit",
      },
      NOW,
    );
    expect(claude).toEqual({
      title: "Claude (work) paused",
      description: "Weekly usage limit reached. Back in 3 hours.",
    });
  });
});
