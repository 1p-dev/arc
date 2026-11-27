import { describe, expect, it } from "vitest";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { buildHeaderChips, buildHeaderStatusTabs, chipCooldown, headerStatusFreshness } from "./header-chips";
import { headerChipTileState, tileCaptionText, tileValueText } from "./tile-state";

/**
 * An Antigravity CLI sign-in's tile (A-1126-41): one per usage entry the runtime sends for it, named by its computer,
 * showing the plan a session named (Google shares no quota left), and Paused while its account rests.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");

const signIn = (over: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot => ({
  provider: "antigravity",
  displayName: "Google · pc",
  windows: [],
  signIn: { harness: "antigravity", nodeId: "node-pc", computerName: "pc", agentIds: ["agy-pc"] },
  ...over,
});

const claude: ProviderUsageSnapshot = {
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "5h", usedPercent: 42 }],
};

function chipsFor(providers: ProviderUsageSnapshot[]) {
  return buildHeaderChips({ providers, accounts: null, ollamaTokens: null, grokTokens: null, now: NOW });
}

describe("an Antigravity CLI sign-in's tile", () => {
  it("is one tile per computer's sign-in, named by the computer, with no account of Arc's behind it", () => {
    const chips = chipsFor([signIn(), signIn({ signIn: { harness: "antigravity", nodeId: "node-mac", computerName: "mac", agentIds: ["agy-mac"] } })]);
    const tabs = buildHeaderStatusTabs(chips);

    expect(tabs.map((tab) => [tab.label, tab.chip.family, tab.chip.profileId])).toEqual([
      ["pc", "Google", undefined],
      ["mac", "Google", undefined],
    ]);
  });

  it("leaves every other provider's tile as it was", () => {
    const without = chipsFor([claude]);
    const withSignIn = chipsFor([claude, signIn()]);

    expect(withSignIn.slice(0, without.length)).toEqual(without);
    expect(withSignIn).toHaveLength(without.length + 1);
  });

  it("shows the plan a session named, never Not read yet: Google shares no reading to wait for", () => {
    const [named] = chipsFor([signIn({ plan: "Google AI Ultra" })]);
    const namedState = headerChipTileState(named, chipCooldown({}, named));
    expect(namedState).toEqual({ kind: "unshared", plan: "Google AI Ultra" });
    expect(tileValueText(namedState)).toBe("Google AI Ultra");

    const [unnamed] = chipsFor([signIn()]);
    expect(tileValueText(headerChipTileState(unnamed, chipCooldown({}, unnamed)))).toBe("Signed in");
  });

  it("shows the most-used limit of the last read, and when it was read", () => {
    const [chip] = chipsFor([
      signIn({
        windows: [
          { label: "Gemini Models · Week", usedPercent: 55, resetAt: NOW + 86_400_000, accountWide: false },
          { label: "Claude and GPT models · 5h", usedPercent: 10, resetAt: NOW + 3_600_000, accountWide: false },
        ],
        observedAt: NOW - 5 * 60_000,
        lastSuccessAt: NOW - 5 * 60_000,
      }),
    ]);
    const state = headerChipTileState(chip, chipCooldown({}, chip));

    expect(state).toEqual({ kind: "meter", percent: 55, label: "Gemini Models · Week" });
    expect(headerStatusFreshness(chip, undefined, NOW)).toBe("Updated 5m ago");
  });

  it("is Paused while the sign-in rests, with the time it is back, and offers no cooldown to clear", () => {
    const until = NOW + 2 * 3_600_000;
    const [chip] = chipsFor([signIn({ resting: { until, reason: "5h-limit" } })]);
    const cooled = chipCooldown({}, chip);
    const state = headerChipTileState(chip, cooled);

    expect(cooled?.profileId).toBe("");
    expect(state).toEqual({ kind: "paused", until });
    expect(tileValueText(state)).toBe("Paused");
    expect(tileCaptionText(state, NOW)).toBe("back in 2h 0m");
  });
});
