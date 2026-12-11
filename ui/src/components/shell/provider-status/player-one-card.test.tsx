/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderAccountsMap } from "@/gateway/jobsApi";
import { invalidateProviderAccounts, loadProviderAccounts } from "@/gateway/providerAccounts";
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
  headerChipProviderId,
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

/** Build a real ProviderAccountsMap via loadProviderAccounts from onboard.status-shaped rows. */
async function accountsFromOnboard(
  rows: Array<Record<string, unknown>>,
  accountOrder: Record<string, string[]> = {},
): Promise<ProviderAccountsMap> {
  invalidateProviderAccounts();
  const gw = {
    status: "connected",
    request: async () => ({ ok: true, payload: { providers: rows, accountOrder } }),
  } as unknown as GatewayClient;
  const loaded = await loadProviderAccounts(gw, { force: true });
  return loaded!;
}

/** Real onboard.status shape for a stored Player One API key (no store.accounts entry; usageKind from manifest). */
const p1OnboardRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  provider: "player-one-provider",
  providerSwitchedOff: false,
  source: "profile",
  type: "api_key",
  preview: "Vault key",
  usageKind: "cpa-key-billing",
  usageLabel: "Player One",
  ...extra,
});

/** Real onboard.status shape for a stored Kimi Code API key (no store.accounts entry). */
const kimiOnboardRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  provider: "kimi",
  providerSwitchedOff: false,
  source: "profile",
  type: "api_key",
  preview: "Vault key",
  ...extra,
});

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
  provider: "anthropic",
  displayName: "Claude",
  profileId: "anthropic:via:cliproxy:a1",
  accountLabel: "Claude Max",
  plan: "Claude Max",
  viaLabel: "CLIProxyAPI",
  status: "active",
  observedAt: NOW,
  lastSuccessAt: NOW,
  windows: [{ label: "5h", usedPercent: 35 }],
};

function chipsFor(providers: ProviderUsageSnapshot[], accounts: ProviderAccountsMap | null = null) {
  return buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });
}

describe("Player One usage card (cpa-key-billing)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    invalidateProviderAccounts();
    mockProviderStatusUrl.mockReset();
    mockProviderStatusUrl.mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds the identical single Player One tile (key, label, state) from real onboard rows when B-5b stamps profileId", async () => {
    const accounts = await accountsFromOnboard([p1OnboardRow("player-one-provider:default")]);
    const snap: ProviderUsageSnapshot = {
      ...ACTIVE_MULTI_DIM_SNAPSHOT,
      profileId: "player-one-provider:default",
    };

    const chips = chipsFor([snap], accounts);
    expect(chips).toHaveLength(1);
    expect(chips[0].key).toBe("Player One");
    expect(chips[0].family).toBe("Player One");
    expect(chips[0].profileId).toBe("player-one-provider:default");
    expect(chips[0].account).toBeNull();
    expect(headerChipSuppliesUsage(chips[0])).toBe(true);
    expect(isCpaKeyBillingUsage(chips[0].provider)).toBe(true);

    const tabs = buildHeaderStatusTabs(chips);
    expect(tabs[0].value).toBe("provider:Player One");
    expect(tabs[0].label).toBe("Player One");
    expect(tabs[0].title).toBe("Player One · Direct");

    const state = headerChipTileState(chips[0], null);
    expect(state).toEqual({ kind: "meter", percent: 72, label: "5-hour", reads: "left" });
    expect(tileValueText(state)).toBe("28% left");
    expect(tileStateWords(state, NOW)).toBe("28% of 5-hour left");
  });

  it("emits two tiles keyed by profileId with real onboard rows when one key is unnamed and one is named (P2-2, kills R14 & R15)", async () => {
    // Real onboard.status rows: default key is unnamed (absent from byProfile!), work key has customName.
    const accounts = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:default"),
      p1OnboardRow("player-one-provider:work", { customName: "Work key" }),
    ]);
    expect(accounts.byProfile["player-one-provider:default"]).toBeUndefined();
    expect(accounts.byProfile["player-one-provider:work"]?.customName).toBe("Work key");

    // Deliberately omit accountLabel on the second snapshot so its name must come from its own joined account (kills R15),
    // and give key 1 a >=85% alert while key 2 is low (kills R14).
    const snaps: ProviderUsageSnapshot[] = [
      {
        ...ACTIVE_MULTI_DIM_SNAPSHOT,
        profileId: "player-one-provider:default",
        windows: [{ label: "5-hour", usedPercent: 90 }],
      },
      {
        ...ACTIVE_MULTI_DIM_SNAPSHOT,
        profileId: "player-one-provider:work",
        plan: "Pro",
        windows: [{ label: "5-hour", usedPercent: 18 }],
      },
    ];

    const chips = chipsFor(snaps, accounts);
    expect(chips.map((c) => [c.key, c.profileId, c.family])).toEqual([
      ["player-one-provider:default", "player-one-provider:default", "Player One"],
      ["player-one-provider:work", "player-one-provider:work", "Player One"],
    ]);
    // Kills R14: each key carries its own percents, max, and alert state.
    expect(chips[0].percents).toEqual([90]);
    expect(chips[0].max).toBe(90);
    expect(headerChipAlertStateKey(chips[0], null)).toBe("usage:red");
    expect(chips[1].percents).toEqual([18]);
    expect(chips[1].max).toBe(18);
    expect(headerChipAlertStateKey(chips[1], null)).toBeNull();
    // Kills R15: each key joins its own account (null for unnamed key 1, named row for key 2).
    expect(chips[0].account).toBeNull();
    expect(chips[1].account?.customName).toBe("Work key");

    const tabs = buildHeaderStatusTabs(chips);
    expect(tabs.map((t) => [t.value, t.label, t.title])).toEqual([
      ["provider:player-one-provider:default", "Player One 1", "Player One · Direct"],
      ["provider:player-one-provider:work", "Work key", "Work key · Player One · Direct"],
    ]);

    expect(tileValueText(headerChipTileState(chips[0], null))).toBe("10% left");
    expect(tileValueText(headerChipTileState(chips[1], null))).toBe("82% left");

    // Respects accountOrder for multi-key providers.
    const sorted = sortHeaderChipsByProviderOrder(chips, ["player-one-provider"], {
      "player-one-provider": ["player-one-provider:work", "player-one-provider:default"],
    });
    expect(sorted.map((c) => c.key)).toEqual(["player-one-provider:work", "player-one-provider:default"]);
  });

  it("keeps a placeholder tile before usage.status answers and renders core Timeout/Unsupported/placeholder snapshots (P2-1)", async () => {
    const one = await accountsFromOnboard([p1OnboardRow("player-one-provider:default")]);

    // Before usage.status first answers (providers: []): placeholder tile reads "Not read yet" for both unnamed and named keys.
    const loadingChips = chipsFor([], one);
    expect(loadingChips).toHaveLength(1);
    expect(loadingChips[0]).toMatchObject({
      key: "Player One",
      family: "Player One",
      providerId: "player-one-provider",
      usageKind: "cpa-key-billing",
      provider: null,
    });
    expect(headerChipSuppliesUsage(loadingChips[0])).toBe(true);
    expect(headerChipProviderId(loadingChips[0])).toBe("player-one-provider");
    expect(tileValueText(headerChipTileState(loadingChips[0], null))).toBe("Not read yet");
    const twoLoading = chipsFor(
      [],
      await accountsFromOnboard([
        p1OnboardRow("player-one-provider:default"),
        p1OnboardRow("player-one-provider:work", { customName: "Work key" }),
      ]),
    );
    expect(twoLoading.map((chip) => tileValueText(headerChipTileState(chip, null)))).toEqual([
      "Not read yet",
      "Not read yet",
    ]);
    const loadingGlyph = renderToStaticMarkup(
      <ProviderStatusGlyph
        family={loadingChips[0].family}
        providerId={headerChipProviderId(loadingChips[0])}
        usageKind={loadingChips[0].usageKind}
      />,
    );
    expect(loadingGlyph).toContain("/icon-192.png");
    expect(loadingGlyph).not.toContain("bg-white");

    // Core outer Timeout snapshot (stamped with usageKind by core): stays visible with Error state.
    const timeoutSnap: ProviderUsageSnapshot = {
      provider: "player-one-provider",
      displayName: "Player One",
      usageKind: "cpa-key-billing",
      profileId: "player-one-provider:default",
      windows: [],
      error: "Timeout",
      observedAt: NOW,
    };
    const [timeoutChip] = chipsFor([timeoutSnap], one);
    expect(timeoutChip?.key).toBe("Player One");
    expect(tileValueText(headerChipTileState(timeoutChip, null))).toBe("Error");

    // Core Unsupported provider snapshot (stamped with usageKind by core): stays visible with Error state.
    const unsupportedSnap: ProviderUsageSnapshot = {
      provider: "player-one-provider",
      displayName: "Player One",
      usageKind: "cpa-key-billing",
      profileId: "player-one-provider:default",
      windows: [],
      error: "Unsupported provider",
      observedAt: NOW,
    };
    const [unsupportedChip] = chipsFor([unsupportedSnap], one);
    expect(unsupportedChip?.key).toBe("Player One");
    expect(tileValueText(headerChipTileState(unsupportedChip, null))).toBe("Error");

    // Core orchestrator placeholder snapshot (in flight, stamped with usageKind): "Not read yet".
    const placeholderSnap: ProviderUsageSnapshot = {
      provider: "player-one-provider",
      displayName: "Player One",
      usageKind: "cpa-key-billing",
      profileId: "player-one-provider:default",
      windows: [],
      refreshing: true,
    };
    const [placeholderChip] = chipsFor([placeholderSnap], one);
    expect(placeholderChip?.key).toBe("Player One");
    expect(tileValueText(headerChipTileState(placeholderChip, null))).toBe("Not read yet");

    // Two keys where key b is still pending (core placeholder snapshot): key a keeps its profileId key, never steals "Player One".
    const two = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:a"),
      p1OnboardRow("player-one-provider:b"),
    ]);
    const twoPendingChips = chipsFor(
      [
        { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:a" },
        { ...placeholderSnap, profileId: "player-one-provider:b" },
      ],
      two,
    );
    expect(twoPendingChips.map((c) => [c.key, tileValueText(headerChipTileState(c, null))])).toEqual([
      ["player-one-provider:a", "28% left"],
      ["player-one-provider:b", "Not read yet"],
    ]);
  });

  it("hides disabled unnamed keys, disabled named keys, switched-off providers, and removed keys using real onboard rows (P2-2)", async () => {
    const removedProvider = await accountsFromOnboard([
      { id: "anthropic:default", provider: "anthropic", source: "profile", type: "oauth" },
    ]);
    expect(chipsFor([ACTIVE_MULTI_DIM_SNAPSHOT], removedProvider)).toEqual([]);

    // Provider switched off entirely: hides both live snapshots and pre-read placeholder.
    const switchedOff = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:default", { providerSwitchedOff: true }),
    ]);
    expect(chipsFor([ACTIVE_MULTI_DIM_SNAPSHOT], switchedOff)).toEqual([]);
    expect(chipsFor([], switchedOff)).toEqual([]);

    // Two unnamed keys, b switched off: b is dropped and live key a keeps family key "Player One".
    const unnamedBDisabled = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:a"),
      p1OnboardRow("player-one-provider:b", { disabled: { until: null, setAt: NOW - 1000 } }),
    ]);
    expect(
      chipsFor(
        [
          { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:a" },
          { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:b" },
          { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:stale" },
        ],
        unnamedBDisabled,
      ).map((c) => [c.key, c.profileId]),
    ).toEqual([["Player One", "player-one-provider:a"]]);

    // Unnamed key a live, named key b disabled: a survives with key "Player One" (not treated as all-disabled).
    const namedBDisabled = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:a"),
      p1OnboardRow("player-one-provider:b", { customName: "Work key", disabled: { until: null, setAt: NOW - 1000 } }),
    ]);
    expect(
      chipsFor(
        [
          { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:a" },
          { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:b" },
        ],
        namedBDisabled,
      ).map((c) => [c.key, c.profileId]),
    ).toEqual([["Player One", "player-one-provider:a"]]);

    // Both keys disabled: no tile and no placeholder.
    const allDisabled = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:a", { disabled: { until: null, setAt: NOW - 1000 } }),
      p1OnboardRow("player-one-provider:b", { disabled: { until: null, setAt: NOW - 1000 } }),
    ]);
    expect(
      chipsFor(
        [
          { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:a" },
          { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:b" },
        ],
        allDisabled,
      ),
    ).toEqual([]);
    expect(chipsFor([], allDisabled)).toEqual([]);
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

  it("renders a via CLIProxyAPI snapshot as an ordinary upstream tile alongside single- and multi-key cpa-key-billing tiles", () => {
    const chips = chipsFor([
      { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:a" },
      { ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:b" },
      ROUTER_SNAPSHOT,
    ]);
    expect(chips.map((c) => [c.key, c.family])).toEqual([
      ["player-one-provider:a", "Player One"],
      ["player-one-provider:b", "Player One"],
      ["anthropic:via:cliproxy:a1", "Claude"],
    ]);
    const viaChip = chips[2];
    expect(viaChip.profileId).toBe("anthropic:via:cliproxy:a1");
    expect(viaChip.viaLabel).toBe("CLIProxyAPI");
    expect(headerChipSuppliesUsage(viaChip)).toBe(true);
    expect(headerChipTileState(viaChip, null)).toEqual({ kind: "meter", percent: 35, label: "5h" });
    expect(tileValueText(headerChipTileState(viaChip, null))).toBe("35%");
  });

  it("applies the same Q5 tile-key and real-profile filtering rules to Kimi Code snapshots", async () => {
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
      windows: [{ label: "5h", usedPercent: 60 }],
    };
    const oneAcc = await accountsFromOnboard([kimiOnboardRow("kimi:default")]);
    expect(chipsFor([kimiOne], oneAcc).map((c) => c.key)).toEqual(["Kimi Code"]);

    // One unnamed + one named Kimi key: both survive, second joins its customName.
    const twoAcc = await accountsFromOnboard([
      kimiOnboardRow("kimi:default"),
      kimiOnboardRow("kimi:work", { customName: "Work Kimi" }),
    ]);
    const twoChips = chipsFor([kimiOne, kimiTwo], twoAcc);
    expect(twoChips.map((c) => c.key)).toEqual(["kimi:default", "kimi:work"]);
    expect(twoChips[1].account?.customName).toBe("Work Kimi");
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

  it("draws the bare brand glyph for cpa-key-billing (no white plate/ring, never Grok fallback)", () => {
    const p1Html = renderToStaticMarkup(
      <ProviderStatusGlyph family="Player One" providerId="player-one-provider" usageKind="cpa-key-billing" />,
    );
    expect(p1Html).toContain("/icon-192.png");
    expect(p1Html).not.toContain("bg-white");
    expect(p1Html).not.toContain("ring-1");
    expect(p1Html).not.toContain("/grok-logo.png");

    const customHtml = renderToStaticMarkup(
      <ProviderStatusGlyph family="Acme Proxy" providerId="acme-proxy" usageKind="cpa-key-billing" />,
    );
    expect(customHtml).toContain(">AC<");
    expect(customHtml).not.toContain("/grok-logo.png");

    const customProviderHtml = renderToStaticMarkup(
      <ProviderStatusGlyph family="Acme Provider" providerId="acme-router" />,
    );
    expect(customProviderHtml).toContain(">AC<");

    const grokHtml = renderToStaticMarkup(<ProviderStatusGlyph family="Grok" providerId="xai" />);
    expect(grokHtml).toContain("/grok-logo.png");
  });

  it("shows the cpa-key-billing plan tag and status link in AccountStatusDetail even when named account is attached", async () => {
    mockProviderStatusUrl.mockImplementation((id) => (id === "player-one-provider" ? "https://status.1p.dev/" : undefined));
    const accounts = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:work", { customName: "Work key" }),
    ]);
    const [chip] = chipsFor([{ ...ACTIVE_MULTI_DIM_SNAPSHOT, profileId: "player-one-provider:work" }], accounts);
    expect(chip.account?.customName).toBe("Work key");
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

  it("preserves held tile order (useHeldTileOrder) and saved alert mutes for a single Player One key", async () => {
    const accounts = await accountsFromOnboard([
      p1OnboardRow("player-one-provider:default"),
      {
        id: "anthropic:work",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        customName: "Work",
        account: { provider: "anthropic", profileSource: "oauth", email: "w@example.com", fetchedAt: NOW },
      },
    ]);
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

  it("renders a real player-one-trial account without crashing even if usage.status omits displayName (T-1208)", async () => {
    // Exact host.example.com onboard.status row for player-one-trial:plan-free-trial.
    const accounts = await accountsFromOnboard([
      {
        id: "player-one-trial:plan-free-trial",
        provider: "player-one-trial",
        providerSwitchedOff: false,
        source: "profile",
        type: "api_key",
        preview: "Vault key",
        customName: "Player One · Free trial",
        accountKind: "included",
        extensionStatus: "installed",
        headerChipMode: "usage",
        providerDisplay: {
          displayName: "Player One AI",
          logo: "player-one-provider",
          familyId: "Player One",
        },
        usageKind: "cpa-key-billing",
        usageLabel: "Player One AI",
      },
    ]);

    // Exact host.example.com usage.status entry at 666a71ce1b where displayName was missing.
    const missingDisplayNameSnap = {
      provider: "player-one-trial",
      windows: [{ label: "Trial allowance", usedPercent: 2.37 }],
      plan: "Player One AI trial",
      usageKind: "cpa-key-billing" as const,
      profileId: "player-one-trial:plan-free-trial",
      accountLabel: "Player One · Free trial",
      observedAt: NOW,
      lastSuccessAt: NOW,
    } as unknown as ProviderUsageSnapshot;

    const chips = chipsFor([missingDisplayNameSnap], accounts);
    expect(chips).toHaveLength(1);
    expect(chips[0].family).toBe("Player One AI");
    expect(chips[0].key).toBe("Player One AI");
    expect(chips[0].profileId).toBe("player-one-trial:plan-free-trial");
    expect(headerChipSuppliesUsage(chips[0])).toBe(true);
    expect(headerChipProviderId(chips[0])).toBe("player-one-trial");

    const tabs = buildHeaderStatusTabs(chips);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].label).toBe("Player One · Free trial");
    expect(tabs[0].title).toBe("Player One · Free trial · Player One AI · Direct");

    const state = headerChipTileState(chips[0], null);
    expect(state).toEqual({ kind: "meter", percent: 2, label: "Trial allowance", reads: "left" });
    expect(tileValueText(state)).toBe("98% left");

    const detailHtml = renderToStaticMarkup(
      <AccountStatusDetail
        tab={tabs[0]}
        state={state}
        cooled={null}
        healthIssue={null}
        alertStateKey={null}
        muteMode="none"
        uses={undefined}
        now={NOW}
        onClose={() => undefined}
        onOpenDetails={() => undefined}
        onStatusRefresh={() => undefined}
        onMuteForever={() => undefined}
        onUnmute={() => undefined}
      />,
    );
    expect(detailHtml).toContain("Player One · Free trial");
    expect(detailHtml).toContain("Player One AI trial");
    expect(detailHtml).toContain("Trial allowance");

    // With the runtime fix in place (displayName: "Player One AI"), the tile key, family and label stay identical.
    const fixedChips = chipsFor([{ ...missingDisplayNameSnap, displayName: "Player One AI" }], accounts);
    expect(fixedChips[0]).toMatchObject({
      key: "Player One AI",
      family: "Player One AI",
      profileId: "player-one-trial:plan-free-trial",
      usageKind: "cpa-key-billing",
    });
    expect(buildHeaderStatusTabs(fixedChips)[0]).toMatchObject({
      label: "Player One · Free trial",
      title: "Player One · Free trial · Player One AI · Direct",
    });
  });

  it("never crashes on an unknown cpa-key-billing snapshot without displayName or a malformed chip without family (T-1208)", () => {
    const unknownSnap = {
      provider: "acme-custom-ai",
      windows: [{ label: "Monthly", usedPercent: 10 }],
      usageKind: "cpa-key-billing" as const,
      profileId: "acme-custom-ai:default",
      accountLabel: "Acme trial",
      observedAt: NOW,
      lastSuccessAt: NOW,
    } as unknown as ProviderUsageSnapshot;

    const chips = chipsFor([unknownSnap], null);
    expect(chips).toHaveLength(1);
    expect(chips[0].family).toBe("acme-custom-ai");
    expect(() => buildHeaderStatusTabs(chips)).not.toThrow();

    // Direct call to buildHeaderStatusTabs with an undefined family and a named account must not throw.
    const malformedChip = {
      ...chips[0],
      family: undefined as unknown as string,
      name: "Named Account",
    };
    const [tab] = buildHeaderStatusTabs([malformedChip]);
    expect(tab.label).toBe("Named Account");
    expect(tab.title).toContain("Named Account");
    expect(headerChipSuppliesUsage(malformedChip)).toBe(true);
    expect(headerChipProviderId(malformedChip)).toBe("acme-custom-ai");
  });
});
