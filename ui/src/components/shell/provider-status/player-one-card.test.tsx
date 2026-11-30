/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProviderAccountsMap } from "@/gateway/jobsApi";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import {
  PROVIDER_ALERT_MUTE_FOREVER,
  getProviderAlertMuteMode,
  isProviderAlertMuted,
  reconcileProviderAlertMutes,
  withProviderAlertMute,
  withProviderAlertMuteForever,
} from "@/lib/provider-alert-mutes";
import {
  buildHeaderChips,
  buildHeaderStatusTabs,
  headerChipAlertStateKey,
  headerChipSuppliesUsage,
  isCpaKeyBillingUsage,
  sortHeaderChipsByProviderOrder,
} from "./header-chips";
import { headerChipTileState, tileCaptionText, tileStateWords, tileValueText } from "./tile-state";
import { orderChipsActiveFirst, tileOrderParts } from "./tile-order";
import { useHeldTileOrder } from "./useHeldTileOrder";
import { ProviderStatusGlyph } from "./StatusTileFace";
import { AccountStatusDetail } from "./AccountStatusDetail";
import { ProviderUsagePanel } from "./AccountUsagePanels";

const mockProviderStatusUrl = vi.hoisted(() => vi.fn<(providerId: string) => string | undefined>(() => undefined));

vi.mock("@/components/ProviderDetailModal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ProviderDetailModal")>()),
  providerStatusUrl: (providerId: string) => mockProviderStatusUrl(providerId),
}));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => ({ request: vi.fn() }),
}));

const NOW = Date.parse("2026-11-28T14:00:00Z");

const ACTIVE_MULTI_DIM_SNAPSHOT: ProviderUsageSnapshot = {
  provider: "player-one-provider",
  displayName: "Player One",
  usageKind: "cpa-key-billing",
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
  usageKind: "cpa-key-billing",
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
  usageKind: "cpa-key-billing",
  plan: "No plan",
  observedAt: NOW,
  lastSuccessAt: NOW,
  windows: [],
};

const ROUTER_SNAPSHOT: ProviderUsageSnapshot = {
  provider: "cliproxy",
  displayName: "CLIProxyAPI",
  usageKind: "router-accounts",
  observedAt: NOW,
  lastSuccessAt: NOW,
  windows: [{ label: "Claude Code", usedPercent: 35 }],
  routerAccounts: [],
};

function chipsFor(providers: ProviderUsageSnapshot[], accounts: ProviderAccountsMap | null = null) {
  return buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });
}

describe("Player One usage card (cpa-key-billing)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockProviderStatusUrl.mockReset();
    mockProviderStatusUrl.mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds the identical single Player One tile (key, label, state) even when B-5b stamps profileId", () => {
    const accounts: ProviderAccountsMap = {
      providerIds: ["player-one-provider"],
      byProvider: {},
      byProfile: {
        "player-one-provider:default": {
          provider: "player-one-provider",
          profileSource: "api_key",
          fetchedAt: NOW,
        },
      },
    };
    const snap: ProviderUsageSnapshot = {
      ...ACTIVE_MULTI_DIM_SNAPSHOT,
      profileId: "player-one-provider:default",
    };

    const chips = chipsFor([snap], accounts);
    expect(chips).toHaveLength(1);
    expect(chips[0].key).toBe("Player One");
    expect(chips[0].family).toBe("Player One");
    expect(chips[0].profileId).toBe("player-one-provider:default");
    expect(headerChipSuppliesUsage(chips[0])).toBe(true);
    expect(isCpaKeyBillingUsage(chips[0].provider)).toBe(true);

    const tabs = buildHeaderStatusTabs(chips);
    expect(tabs[0].value).toBe("provider:Player One");
    expect(tabs[0].label).toBe("Player One");
    expect(tabs[0].title).toBe("Player One");

    const state = headerChipTileState(chips[0], null);
    expect(state).toEqual({ kind: "meter", percent: 72, label: "5-hour", reads: "left" });
    expect(tileValueText(state)).toBe("28% left");
    expect(tileStateWords(state, NOW)).toBe("28% of 5-hour left");
  });

  it("emits two tiles keyed by profileId when two Player One keys are stored (Q5)", () => {
    const accounts: ProviderAccountsMap = {
      providerIds: ["player-one-provider"],
      byProvider: {},
      byProfile: {
        "player-one-provider:default": {
          provider: "player-one-provider",
          profileSource: "api_key",
          fetchedAt: NOW,
        },
        "player-one-provider:work": {
          provider: "player-one-provider",
          profileSource: "api_key",
          customName: "Work key",
          fetchedAt: NOW,
        },
      },
    };
    const snaps: ProviderUsageSnapshot[] = [
      { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:default" },
      {
        ...ACTIVE_MULTI_DIM_SNAPSHOT,
        profileId: "player-one-provider:work",
        accountLabel: "Work key",
        plan: "Pro",
        windows: [{ label: "5-hour", usedPercent: 18 }],
      },
    ];

    const chips = chipsFor(snaps, accounts);
    expect(chips.map((c) => [c.key, c.profileId, c.family])).toEqual([
      ["player-one-provider:default", "player-one-provider:default", "Player One"],
      ["player-one-provider:work", "player-one-provider:work", "Player One"],
    ]);

    const tabs = buildHeaderStatusTabs(chips);
    expect(tabs.map((t) => [t.value, t.label, t.title])).toEqual([
      ["provider:player-one-provider:default", "Player One 1", "Player One"],
      ["provider:player-one-provider:work", "Work key", "Player One: Work key"],
    ]);

    expect(tileValueText(headerChipTileState(chips[0], null))).toBe("28% left");
    expect(tileValueText(headerChipTileState(chips[1], null))).toBe("82% left");

    // Respects accountOrder for multi-key providers.
    const sorted = sortHeaderChipsByProviderOrder(chips, ["player-one-provider"], {
      "player-one-provider": ["player-one-provider:work", "player-one-provider:default"],
    });
    expect(sorted.map((c) => c.key)).toEqual(["player-one-provider:work", "player-one-provider:default"]);
  });

  it("keys on snapshot.usageKind cpa-key-billing rather than the Player One name or provider id", () => {
    // A differently named provider with usageKind: "cpa-key-billing" gets the full tile and panel behaviour.
    const genericSnap: ProviderUsageSnapshot = {
      provider: "acme-proxy",
      displayName: "Acme Proxy",
      usageKind: "cpa-key-billing",
      plan: "Unlimited",
      observedAt: NOW,
      lastSuccessAt: NOW,
      windows: [],
    };
    const [genericChip] = chipsFor([genericSnap]);
    expect(genericChip).toMatchObject({ key: "Acme Proxy", family: "Acme Proxy" });
    expect(headerChipSuppliesUsage(genericChip)).toBe(true);
    expect(headerChipTileState(genericChip, null)).toEqual({ kind: "no-limits", label: "Unlimited" });
    expect(renderToStaticMarkup(<ProviderUsagePanel provider={genericSnap} />)).toContain(
      "Unlimited plan assigned to this key",
    );

    const genericMeterSnap: ProviderUsageSnapshot = {
      ...genericSnap,
      plan: "Pro",
      windows: [{ label: "5-hour", usedPercent: 30 }],
    };
    const [meterChip] = chipsFor([genericMeterSnap]);
    expect(headerChipTileState(meterChip, null)).toEqual({ kind: "meter", percent: 30, label: "5-hour", reads: "left" });
    expect(renderToStaticMarkup(<ProviderUsagePanel provider={genericMeterSnap} />)).toContain("70% left");

    // A snapshot naming Player One WITHOUT usageKind: "cpa-key-billing" gets none of the cpa-key-billing paths.
    const plainPlayerOne: ProviderUsageSnapshot = {
      provider: "player-one-provider",
      displayName: "Player One",
      plan: "No plan",
      observedAt: NOW,
      lastSuccessAt: NOW,
      windows: [],
    };
    expect(chipsFor([plainPlayerOne])).toEqual([]);
    expect(
      headerChipSuppliesUsage({
        family: "Player One",
        provider: plainPlayerOne,
      }),
    ).toBe(false);
    // A usage-supplying family without usageKind: "cpa-key-billing" never gets reads: "left" or "No plan" labels.
    expect(
      headerChipTileState(
        {
          key: "Kimi Code",
          family: "Kimi Code",
          provider: { ...plainPlayerOne, provider: "kimi", displayName: "Kimi Code", windows: [{ label: "5-hour", usedPercent: 0 }] },
          percents: [0],
          max: 0,
          tokenUsage: null,
          account: null,
        },
        null,
      ),
    ).toEqual({ kind: "idle" });
    expect(
      headerChipTileState(
        {
          key: "Kimi Code",
          family: "Kimi Code",
          provider: { ...plainPlayerOne, provider: "kimi", displayName: "Kimi Code" },
          percents: [],
          max: 0,
          tokenUsage: null,
          account: null,
        },
        null,
      ),
    ).toEqual({ kind: "no-limits" });
    const plainHtml = renderToStaticMarkup(<ProviderUsagePanel provider={plainPlayerOne} />);
    expect(plainHtml).not.toContain("No plan assigned to this key");
    expect(plainHtml).not.toContain("Plan limits apply per key");
  });

  it("leaves the router tile untouched alongside single- and multi-key cpa-key-billing tiles", () => {
    const chips = chipsFor([
      { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:a" },
      { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:b" },
      ROUTER_SNAPSHOT,
    ]);
    expect(chips.map((c) => [c.key, c.family])).toEqual([
      ["player-one-provider:a", "Player One"],
      ["player-one-provider:b", "Player One"],
      ["router:cliproxy", "Router"],
    ]);
    const routerChip = chips[2];
    expect(headerChipSuppliesUsage(routerChip)).toBe(true);
    expect(headerChipTileState(routerChip, null)).toEqual({ kind: "meter", percent: 35, label: "Claude Code" });
    expect(tileValueText(headerChipTileState(routerChip, null))).toBe("35%");
  });

  it("hides unconfigured, switched-off, disabled, or removed cpa-key-billing keys", () => {
    const removedProvider: ProviderAccountsMap = {
      providerIds: ["anthropic"],
      byProvider: {},
      byProfile: {},
    };
    expect(chipsFor([ACTIVE_MULTI_DIM_SNAPSHOT], removedProvider)).toEqual([]);

    const oneDisabledOfTwo: ProviderAccountsMap = {
      providerIds: ["player-one-provider"],
      byProvider: {},
      byProfile: {
        "player-one-provider:default": {
          provider: "player-one-provider",
          profileSource: "api_key",
          fetchedAt: NOW,
        },
        "player-one-provider:off": {
          provider: "player-one-provider",
          profileSource: "api_key",
          disabled: { until: null, setAt: NOW },
          fetchedAt: NOW,
        },
      },
    };
    const visible = chipsFor(
      [
        { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:default" },
        { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:off" },
        { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:stale" },
      ],
      oneDisabledOfTwo,
    );
    expect(visible.map((c) => [c.key, c.profileId])).toEqual([["Player One", "player-one-provider:default"]]);
  });

  it("applies the same Q5 tile-key rule to multi-key Kimi Code snapshots", () => {
    const kimiOne: ProviderUsageSnapshot = {
      provider: "kimi",
      displayName: "Kimi Code",
      profileId: "kimi:default",
      windows: [{ label: "5h", usedPercent: 20 }],
    };
    const kimiTwo: ProviderUsageSnapshot = {
      provider: "kimi",
      displayName: "Kimi Code",
      profileId: "kimi:work",
      accountLabel: "Work",
      windows: [{ label: "5h", usedPercent: 60 }],
    };
    expect(chipsFor([kimiOne]).map((c) => c.key)).toEqual(["Kimi Code"]);
    expect(chipsFor([kimiOne, kimiTwo]).map((c) => c.key)).toEqual(["kimi:default", "kimi:work"]);
  });

  it("shows 100% left (not Idle) when a window has 0% used", () => {
    const freshSnap: ProviderUsageSnapshot = {
      provider: "player-one-provider",
      displayName: "Player One",
      usageKind: "cpa-key-billing",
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

  it("draws the provider glyph from ProviderLogo for cpa-key-billing (never falling back to Grok)", () => {
    const p1Html = renderToStaticMarkup(
      <ProviderStatusGlyph family="Player One" providerId="player-one-provider" usageKind="cpa-key-billing" />,
    );
    expect(p1Html).toContain("/icon-192.png");
    expect(p1Html).not.toContain("/grok-logo.png");

    const customHtml = renderToStaticMarkup(
      <ProviderStatusGlyph family="Acme Proxy" providerId="acme-proxy" usageKind="cpa-key-billing" />,
    );
    expect(customHtml).toContain(">AC<");
    expect(customHtml).not.toContain("/grok-logo.png");

    const grokHtml = renderToStaticMarkup(<ProviderStatusGlyph family="Grok" providerId="xai" />);
    expect(grokHtml).toContain("/grok-logo.png");
  });

  it("shows the cpa-key-billing plan tag and status link in AccountStatusDetail even when account is attached", () => {
    mockProviderStatusUrl.mockImplementation((id) => (id === "player-one-provider" ? "https://status.1p.dev/" : undefined));
    const accounts: ProviderAccountsMap = {
      providerIds: ["player-one-provider"],
      byProvider: {},
      byProfile: {
        "player-one-provider:default": {
          provider: "player-one-provider",
          profileSource: "api_key",
          fetchedAt: NOW,
        },
      },
    };
    const [chip] = chipsFor([{ ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:default" }], accounts);
    const [tab] = buildHeaderStatusTabs([chip]);
    const state = headerChipTileState(chip, null);

    const html = renderToStaticMarkup(
      <AccountStatusDetail
        tab={tab}
        state={state}
        cooled={null}
        healthIssue={null}
        alertStateKey={null}
        muteMode="none"
        uses={undefined}
        now={NOW}
        onClose={() => {}}
        onOpenDetails={() => {}}
        onStatusRefresh={() => {}}
        onMuteForever={() => {}}
        onUnmute={() => {}}
      />,
    );
    expect(html).toContain("Team Starter");
    expect(html).toContain("https://status.1p.dev/");
    expect(html).toContain("Service status");
    expect(mockProviderStatusUrl).toHaveBeenCalledWith("player-one-provider");
  });

  it("preserves held tile order (useHeldTileOrder) and saved alert mutes for a single Player One key", () => {
    const accounts: ProviderAccountsMap = {
      providerIds: ["player-one-provider", "anthropic"],
      byProvider: {},
      byProfile: {
        "player-one-provider:default": {
          provider: "player-one-provider",
          profileSource: "api_key",
          fetchedAt: NOW,
        },
        "anthropic:work": {
          provider: "anthropic",
          profileSource: "oauth",
          customName: "Work",
          fetchedAt: NOW,
        },
      },
    };
    const claudeSnap: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:work",
      windows: [{ label: "5h", usedPercent: 40 }],
    };
    const activeChips = chipsFor(
      [{ ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:default" }, claudeSnap],
      accounts,
    );
    const activeStates = Object.fromEntries(activeChips.map((c) => [c.key, headerChipTileState(c, null)]));
    const initialParts = tileOrderParts(activeChips, activeStates);
    expect(initialParts["Player One"]).toBe(0);

    // Panel opens and holds parts under the legacy "Player One" key.
    const { result, rerender } = renderHook(
      ({ live, refreshing }) => useHeldTileOrder(live, refreshing),
      { initialProps: { live: initialParts, refreshing: false } },
    );
    act(() => result.current.hold());

    // Player One becomes blocked (live part 2) while the panel is open: held order keeps it first (part 0).
    const blockedChips = chipsFor(
      [{ ...BLOCKED_SNAPSHOT, profileId: "player-one-provider:default" }, claudeSnap],
      accounts,
    );
    const blockedStates = Object.fromEntries(blockedChips.map((c) => [c.key, headerChipTileState(c, null)]));
    const blockedLiveParts = tileOrderParts(blockedChips, blockedStates);
    expect(blockedLiveParts["Player One"]).toBe(2);

    rerender({ live: blockedLiveParts, refreshing: false });
    expect(result.current.parts["Player One"]).toBe(0);
    expect(orderChipsActiveFirst(blockedChips, result.current.parts).map((c) => c.key)).toEqual([
      "Player One",
      "anthropic:work",
    ]);

    // Saved mutes under "Player One" (forever and state-scoped) survive B-5b stamping profileId.
    const blockedChip = blockedChips[0];
    const alertState = headerChipAlertStateKey(blockedChip, null);
    expect(alertState).toBe("usage:red");

    const foreverMutes = withProviderAlertMuteForever({}, "Player One");
    expect(foreverMutes).toEqual({ "Player One": PROVIDER_ALERT_MUTE_FOREVER });
    expect(getProviderAlertMuteMode(foreverMutes, blockedChip.key, alertState)).toBe("forever");
    expect(isProviderAlertMuted(foreverMutes, blockedChip.key, alertState)).toBe(true);
    expect(reconcileProviderAlertMutes(foreverMutes, { [blockedChip.key]: alertState }, true)).toEqual(foreverMutes);

    const stateMutes = withProviderAlertMute({}, "Player One", alertState!);
    expect(getProviderAlertMuteMode(stateMutes, blockedChip.key, alertState)).toBe("state");
    expect(reconcileProviderAlertMutes(stateMutes, { [blockedChip.key]: alertState }, true)).toEqual(stateMutes);
  });
});
