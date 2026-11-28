/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { buildHeaderChips, buildHeaderStatusTabs } from "./header-chips";
import { headerChipTileState, tileCaptionText, tileStateWords, tileValueText } from "./tile-state";
import { ProviderUsagePanel } from "./AccountUsagePanels";

const NOW = Date.parse("2026-11-28T14:00:00Z");

const ACTIVE_MULTI_DIM_SNAPSHOT: ProviderUsageSnapshot = {
  provider: "player-one-provider",
  displayName: "Player One",
  plan: "Team Starter",
  observedAt: NOW,
  lastSuccessAt: NOW,
  windows: [
    {
      label: "5-hour",
      usedPercent: 72,
      resetAt: Date.parse("2026-11-28T18:00:00Z"),
      dimensions: [
        {
          metric: "amount",
          currency: "USD",
          limit: "10",
          used: "3.5",
          remaining: "6.5",
          usedPercent: 35,
        },
        {
          metric: "requests",
          limit: "500",
          used: "100",
          remaining: "400",
          usedPercent: 20,
        },
      ],
    },
    {
      label: "Weekly",
      usedPercent: 25,
      resetAt: Date.parse("2026-12-05T00:00:00Z"),
    },
  ],
};

const BLOCKED_SNAPSHOT: ProviderUsageSnapshot = {
  provider: "player-one-provider",
  displayName: "Player One",
  plan: "Starter",
  observedAt: NOW,
  lastSuccessAt: NOW,
  windows: [
    {
      label: "5-hour",
      usedPercent: 100,
      resetAt: Date.parse("2026-11-28T18:00:00Z"),
      blocked: true,
      retryAt: Date.parse("2026-11-28T18:05:00Z"),
      dimensions: [
        {
          metric: "requests",
          limit: "200",
          used: "40",
          remaining: "160",
          usedPercent: 20,
        },
      ],
    },
  ],
};

const NO_PLAN_SNAPSHOT: ProviderUsageSnapshot = {
  provider: "player-one-provider",
  displayName: "Player One",
  plan: "No plan",
  observedAt: NOW,
  lastSuccessAt: NOW,
  windows: [],
};

function chipsFor(providers: ProviderUsageSnapshot[]) {
  return buildHeaderChips({ providers, accounts: null, ollamaTokens: null, grokTokens: null, now: NOW });
}

describe("Player One usage card", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds one simple Player One chip with remaining % on the tile face", () => {
    const chips = chipsFor([ACTIVE_MULTI_DIM_SNAPSHOT]);
    expect(chips).toHaveLength(1);
    expect(chips[0].family).toBe("Player One");

    const tabs = buildHeaderStatusTabs(chips);
    expect(tabs[0].label).toBe("Player One");

    const state = headerChipTileState(chips[0], null);
    expect(state).toEqual({ kind: "meter", percent: 72, label: "5-hour", reads: "left" });
    expect(tileValueText(state)).toBe("28% left");
    expect(tileStateWords(state, NOW)).toBe("28% of 5-hour left");
  });

  it("shows 100% left (not Idle) when a window has 0% used", () => {
    const freshSnap: ProviderUsageSnapshot = {
      provider: "player-one-provider",
      displayName: "Player One",
      plan: "Starter",
      observedAt: NOW,
      lastSuccessAt: NOW,
      windows: [{ label: "5-hour", usedPercent: 0 }],
    };
    const [chip] = chipsFor([freshSnap]);
    const state = headerChipTileState(chip, null);
    expect(tileValueText(state)).toBe("100% left");
  });

  it("shows Blocked with retry countdown on the tile face when a window is blocked", () => {
    const [chip] = chipsFor([BLOCKED_SNAPSHOT]);
    const state = headerChipTileState(chip, null);
    expect(state).toEqual({
      kind: "blocked",
      label: "5-hour",
      retryAt: Date.parse("2026-11-28T18:05:00Z"),
    });
    expect(tileValueText(state)).toBe("Blocked");
    expect(tileCaptionText(state, NOW)).toBe("back in 4h 5m");
    expect(tileStateWords(state, NOW)).toBe("blocked, back in 4h 5m");
  });

  it("shows No plan (never zero) on the tile face and panel when unbound", () => {
    const [chip] = chipsFor([NO_PLAN_SNAPSHOT]);
    const state = headerChipTileState(chip, null);
    expect(state).toEqual({ kind: "no-limits", label: "No plan" });
    expect(tileValueText(state)).toBe("No plan");

    const html = renderToStaticMarkup(<ProviderUsagePanel provider={NO_PLAN_SNAPSHOT} />);
    expect(html).toContain("No plan assigned to this key");
    expect(html).toContain("Plan limits apply per key, not as a shared team budget.");
    expect(html).not.toContain("0%");
  });

  it("shows Unlimited (never No plan or zero) when bound to an unlimited plan", () => {
    const unlimitedSnap: ProviderUsageSnapshot = {
      ...NO_PLAN_SNAPSHOT,
      plan: "Unlimited",
    };
    const [chip] = chipsFor([unlimitedSnap]);
    const state = headerChipTileState(chip, null);
    expect(state).toEqual({ kind: "no-limits", label: "Unlimited" });
    expect(tileValueText(state)).toBe("Unlimited");

    const html = renderToStaticMarkup(<ProviderUsagePanel provider={unlimitedSnap} />);
    expect(html).toContain("Unlimited plan assigned to this key");
    expect(html).toContain("Plan limits apply per key, not as a shared team budget.");
    expect(html).not.toContain("No plan");
    expect(html).not.toContain("0%");
  });

  it("renders one bar per window with remaining %, other dimensions in detail, and per-key note", () => {
    const html = renderToStaticMarkup(<ProviderUsagePanel provider={ACTIVE_MULTI_DIM_SNAPSHOT} />);
    expect(html.match(/role="meter"/g)).toHaveLength(2);
    expect(html).toContain("5-hour");
    expect(html).toContain("28% left");
    expect(html).toContain("Weekly");
    expect(html).toContain("75% left");
    expect(html).toContain("Other window limits");
    expect(html).toContain("$6.50 / $10.00 left");
    expect(html).toContain("400 / 500 left");
    expect(html).toContain("Plan limits apply per key, not as a shared team budget.");
  });

  it("renders Blocked and retry time on a blocked window", () => {
    const html = renderToStaticMarkup(<ProviderUsagePanel provider={BLOCKED_SNAPSHOT} />);
    expect(html).toContain("Blocked");
    expect(html).toContain("Retry in");
    expect(html).toContain("160 / 200 left");
  });
});
