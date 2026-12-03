/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderAccountsMap } from "@/gateway/jobsApi";
import { invalidateProviderAccounts, loadProviderAccounts } from "@/gateway/providerAccounts";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { AccountUsageSection } from "@/components/provider-detail/AccountUsage";
import {
  buildHeaderChips,
  buildHeaderStatusTabs,
  chipCooldown,
  headerChipAlertStateKey,
  headerChipProviderId,
  headerChipSuppliesUsage,
  headerStatusFreshness,
  resolveHeaderProviderAlert,
  sortHeaderChipsByProviderOrder,
  type HeaderStatusTab,
} from "./header-chips";
import { AccountStatusDetail } from "./AccountStatusDetail";
import { ProviderStatusTileFace } from "./StatusTileFace";
import { headerChipTileState, tileCaptionText, tileValueText } from "./tile-state";

/**
 * Unified per-profile header usage tiles and account windows for derived router accounts (`cliproxy:aN`,
 * router-accounts Step 4b).
 *
 * Every derived account behind CLIProxyAPI (orchestrated Claude/Codex sign-ins and projected Antigravity/Grok/Kimi)
 * flows through ordinary per-profile snapshots without a separate per-ref `RouterAccountsPanel` or combined family
 * tile. The unscoped `usageKind: "router-accounts"` snapshot is retained solely for router-level management-key
 * errors or IP bans.
 */

const NOW = Date.parse("2026-12-02T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const REF = {
  a1: "b3263a0d452221ce",
  a2: "1328c7d93aa8cf7d",
  a3: "a98301411618fb0b",
  a4: "4db1e2068d8a231b",
  a5: "c64667cf2554cbd2",
  a6: "e7d35c50fee48e4f",
};

async function accountsFromOnboard(providers: unknown[]): Promise<ProviderAccountsMap> {
  invalidateProviderAccounts();
  const gw = {
    status: "connected",
    request: vi.fn(async () => ({ ok: true, payload: { providers, accountOrder: {} } })),
  } as unknown as GatewayClient;
  const loaded = await loadProviderAccounts(gw, { force: true });
  if (!loaded) throw new Error("expected loaded ProviderAccountsMap");
  return loaded;
}

function chipsFor(providers: ProviderUsageSnapshot[], accounts: ProviderAccountsMap | null = null) {
  return buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });
}

function renderDetail(tab: HeaderStatusTab) {
  const cooled = chipCooldown({}, tab.chip);
  const state = headerChipTileState(tab.chip, cooled);
  const alertKey = headerChipAlertStateKey(tab.chip, cooled);
  return render(
    <MemoryRouter>
      <AccountStatusDetail
        tab={tab}
        state={state}
        cooled={cooled}
        healthIssue={null}
        alertStateKey={alertKey}
        muteMode="none"
        uses={undefined}
        now={NOW}
        onClose={() => {}}
        onOpenDetails={() => {}}
        onStatusRefresh={() => {}}
        onMuteForever={() => {}}
        onUnmute={() => {}}
      />
    </MemoryRouter>,
  );
}

const routerConnectionRow = {
  id: "cliproxy:default",
  provider: "cliproxy",
  source: "profile",
  type: "api_key",
  usageKind: "router-accounts",
  usageLabel: "CLIProxyAPI",
};

const unscopedHealthyRouterSnapshot = (over: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot => ({
  provider: "cliproxy",
  displayName: "CLIProxyAPI",
  usageKind: "router-accounts",
  windows: [{ label: "Claude Code", usedPercent: 49, resetAt: NOW + 3 * HOUR }],
  observedAt: NOW - MINUTE,
  lastSuccessAt: NOW - MINUTE,
  routerAccounts: [],
  ...over,
});

const derivedOnboardRows = [
  routerConnectionRow,
  {
    id: "cliproxy:a1",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    routerAccount: { prefix: "a1", ref: REF.a1, type: "claude", label: "claude-main", plan: "max", from: "cliproxy:default" },
  },
  {
    id: "cliproxy:a2",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    routerAccount: { prefix: "a2", ref: REF.a2, type: "antigravity", label: "ag-main", from: "cliproxy:default" },
  },
  {
    id: "cliproxy:a3",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    customName: "Claude Three",
    routerAccount: {
      prefix: "a3",
      ref: REF.a3,
      type: "claude",
      label: "someone@example.test", // pii-ok: fake
      from: "cliproxy:default",
    },
  },
  {
    id: "cliproxy:a6",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    // Non-operator row: routerAccount.label is omitted so email never leaks; tile uses plan + prefix / accountLabel.
    routerAccount: { prefix: "a6", ref: REF.a6, type: "codex", plan: "plus", from: "cliproxy:default" },
  },
  {
    id: "cliproxy:off-op",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    disabled: { until: null, setAt: NOW - HOUR },
    routerAccount: { prefix: "offop", ref: REF.a4, type: "claude", label: "Hidden Op", from: "cliproxy:default" },
  },
  {
    id: "cliproxy:off-router",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    routerAccount: {
      prefix: "offr",
      ref: REF.a5,
      type: "claude",
      label: "Hidden Router",
      disabledInRouter: true,
      from: "cliproxy:default",
    },
  },
  {
    id: "anthropic:direct",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Direct Claude",
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email: "direct@example.test", // pii-ok: fake
      planLabel: "Claude Max",
      fetchedAt: NOW - MINUTE,
    },
  },
];

const derivedSnapshots = (over: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot[] => [
  unscopedHealthyRouterSnapshot(over),
  {
    provider: "cliproxy",
    displayName: "CLIProxyAPI",
    profileId: "cliproxy:a1",
    accountLabel: "Claude Code a1",
    plan: "Claude Code",
    routerAccountStatus: "active",
    windows: [
      { label: "5h", usedPercent: 49, resetAt: NOW + 3 * HOUR },
      { label: "Week", usedPercent: 23, resetAt: NOW + 6 * DAY },
    ],
    observedAt: NOW - MINUTE,
    lastSuccessAt: NOW - MINUTE,
    nextRefreshAt: NOW + 9 * MINUTE,
    ...over,
  },
  {
    provider: "cliproxy",
    displayName: "CLIProxyAPI",
    profileId: "cliproxy:a2",
    accountLabel: "Antigravity a2",
    plan: "Antigravity",
    routerAccountStatus: "blocked",
    windows: [
      {
        label: "Antigravity",
        usedPercent: 100,
        blocked: true,
        retryAt: NOW + 3 * DAY + 7 * HOUR,
        resetAt: NOW + 3 * DAY + 7 * HOUR,
      },
    ],
    observedAt: NOW - MINUTE,
    lastSuccessAt: NOW - MINUTE,
    nextRefreshAt: NOW + 5 * MINUTE,
    ...over,
  },
  {
    provider: "cliproxy",
    displayName: "CLIProxyAPI",
    profileId: "cliproxy:a3",
    accountLabel: "Claude Code a3",
    plan: "Claude Code",
    routerAccountStatus: "cooling",
    resting: { until: NOW + 25 * MINUTE, reason: "rate_limit" },
    windows: [],
    observedAt: NOW - MINUTE,
    lastSuccessAt: NOW - MINUTE,
    nextRefreshAt: NOW + 9 * MINUTE,
    ...over,
  },
  {
    provider: "cliproxy",
    displayName: "CLIProxyAPI",
    profileId: "cliproxy:a6",
    accountLabel: "Codex a6",
    plan: "Codex",
    routerAccountStatus: "active",
    windows: [],
    observedAt: NOW - MINUTE,
    lastSuccessAt: NOW - MINUTE,
    nextRefreshAt: NOW + 9 * MINUTE,
    ...over,
  },
  {
    provider: "anthropic",
    displayName: "Claude",
    profileId: "anthropic:direct",
    windows: [{ label: "5h", usedPercent: 11, resetAt: NOW + 3 * HOUR }],
    observedAt: NOW - MINUTE,
    lastSuccessAt: NOW - MINUTE,
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  invalidateProviderAccounts();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("unified per-profile header tiles for derived router accounts (Step 4b)", () => {
  it("renders one ordinary per-profile tile per visible derived account, with no combined CLIProxyAPI tile and no merge with direct accounts", async () => {
    const accounts = await accountsFromOnboard(derivedOnboardRows);
    const chips = chipsFor(derivedSnapshots(), accounts);
    const tabs = buildHeaderStatusTabs(chips);

    // No unscoped combined `router:cliproxy` tile; disabled/router-disabled accounts stay hidden; direct account stays separate.
    expect(
      tabs.map((tab) => [tab.chip.key, tab.label, tab.title, tab.chip.routerAccount?.company ?? null]),
    ).toEqual([
      ["cliproxy:a1", "claude-main", "claude-main (via CLIProxyAPI)", "anthropic"],
      ["cliproxy:a2", "ag-main", "ag-main (via CLIProxyAPI)", "google"],
      ["cliproxy:a3", "Claude Three", "Claude Three (via CLIProxyAPI)", "anthropic"],
      ["cliproxy:a6", "Codex a6", "Codex a6 (via CLIProxyAPI)", "openai"],
      ["anthropic:direct", "Direct Claude", "Claude: Direct Claude", null],
    ]);
    expect(chips.every((chip) => headerChipSuppliesUsage(chip))).toBe(true);
    expect(headerChipProviderId(chips[0]!)).toBe("cliproxy");

    // Non-operator fallback when usage snapshot has not arrived yet: plan + prefix, never email or generic router name.
    const pendingTabs = buildHeaderStatusTabs(chipsFor([], accounts));
    const pendingCodex = pendingTabs.find((t) => t.chip.key === "cliproxy:a6")!;
    expect(pendingCodex.label).toBe("ChatGPT Plus a6");
    expect(tileValueText(headerChipTileState(pendingCodex.chip, null))).toBe("Not read yet");

    // Respects providerOrder and cliproxy accountOrder just like direct accounts.
    const sorted = sortHeaderChipsByProviderOrder(chips, ["anthropic", "cliproxy"], {
      cliproxy: ["cliproxy:a6", "cliproxy:a1", "cliproxy:a2", "cliproxy:a3"],
    });
    expect(sorted.map((chip) => chip.key)).toEqual([
      "anthropic:direct",
      "cliproxy:a6",
      "cliproxy:a1",
      "cliproxy:a2",
      "cliproxy:a3",
    ]);
  });

  it("renders service glyph without 'via CLIProxyAPI' on the tile face, and ordinary ProviderUsagePanel in the detail", async () => {
    const accounts = await accountsFromOnboard(derivedOnboardRows);
    const tabs = buildHeaderStatusTabs(chipsFor(derivedSnapshots(), accounts));
    const a1Tab = tabs.find((t) => t.chip.key === "cliproxy:a1")!;
    const a6Tab = tabs.find((t) => t.chip.key === "cliproxy:a6")!;
    const a1State = headerChipTileState(a1Tab.chip, null);

    const { container, rerender } = render(
      <MemoryRouter>
        <ProviderStatusTileFace
          tab={a1Tab}
          state={a1State}
          now={NOW}
          selected
          alertStateKey={null}
          muteMode="none"
        />
        <AccountStatusDetail
          tab={a1Tab}
          state={a1State}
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
        />
      </MemoryRouter>,
    );

    // Frank, 1 Dec 16:26: no "via CLIProxyAPI" on the small tile face; detail subtitle names it.
    expect(container.querySelector("[data-tile-via]")).toBeNull();
    expect(container.querySelector("[data-tile-value]")?.textContent).toBe("49%");
    expect(container.querySelector("[data-account-name]")?.textContent).toBe("claude-main");
    expect(screen.getByText(/Claude Code.*via CLIProxyAPI/)).toBeTruthy();
    expect(screen.getByText("Claude Max")).toBeTruthy();
    expect(container.querySelector("[data-provider-usage]")).not.toBeNull();
    expect(container.querySelector("[data-router-accounts]")).toBeNull();
    expect(container.querySelector("[data-router-managed]")).toBeNull();

    // Codex Plus derived account with empty windows reads Idle on tile and "No usage limits observed yet." in detail.
    const a6State = headerChipTileState(a6Tab.chip, null);
    expect(tileValueText(a6State)).toBe("Idle");
    rerender(
      <MemoryRouter>
        <AccountStatusDetail
          tab={a6Tab}
          state={a6State}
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
        />
      </MemoryRouter>,
    );
    expect(screen.getByText("ChatGPT Plus")).toBeTruthy();
    expect(screen.getByText("No usage limits observed yet.")).toBeTruthy();
  });

  it("preserves Signed out and Error states even on stale reads with refreshIssue (div-arc-ui trap)", async () => {
    const accounts = await accountsFromOnboard([
      routerConnectionRow,
      {
        id: "cliproxy:a1",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a1", ref: REF.a1, type: "claude", label: "claude-signed-out", from: "cliproxy:default" },
      },
      {
        id: "cliproxy:a2",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a2", ref: REF.a2, type: "codex", label: "codex-stale-signed-out", from: "cliproxy:default" },
      },
      {
        id: "cliproxy:a3",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a3", ref: REF.a3, type: "xai", label: "grok-err", from: "cliproxy:default" },
      },
    ]);

    // 1. Orchestrated vendor 401 after a previous good read: keeps last-good 5h/Week bars + auth refreshIssue + routerAccountStatus.
    const vendor401Issue = {
      reason: "auth" as const,
      severity: "error" as const,
      title: "Signed out",
      message: "This account behind CLIProxyAPI needs a fresh sign-in in the router's panel.",
      action: "review_setup" as const,
      actionLabel: "Open Accounts",
      detail: "HTTP 401",
      attention: true,
    };
    const staleTimeout = {
      stale: true,
      error: "Timeout",
      observedAt: NOW - MINUTE,
      lastSuccessAt: NOW - 11 * MINUTE,
      nextRefreshAt: NOW + 2 * MINUTE,
      refreshIssue: { message: "Usage refresh timed out.", observedAt: NOW - MINUTE, retryAt: NOW + 2 * MINUTE },
    };

    const snaps: ProviderUsageSnapshot[] = [
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a1",
        accountLabel: "Claude Code a1",
        plan: "Claude Code",
        routerAccountStatus: "needs-sign-in",
        windows: [
          { label: "5h", usedPercent: 49, resetAt: NOW + 3 * HOUR },
          { label: "Week", usedPercent: 23, resetAt: NOW + 6 * DAY },
        ],
        stale: true,
        observedAt: NOW - MINUTE,
        lastSuccessAt: NOW - 11 * MINUTE,
        nextRefreshAt: NOW + 9 * MINUTE,
        error: "Signed out",
        refreshIssue: {
          message: "Signed out",
          observedAt: NOW - MINUTE,
          retryAt: NOW + 9 * MINUTE,
          issue: vendor401Issue,
        },
      },
      // 2. Projected router account with routerAccountStatus: "needs-sign-in" while router read is stale on a non-auth timeout refreshIssue.
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a2",
        accountLabel: "Codex a2",
        plan: "Codex",
        routerAccountStatus: "needs-sign-in",
        windows: [],
        ...staleTimeout,
      },
      // 3. Projected router account with routerAccountStatus: "error" while router read is stale on a timeout refreshIssue.
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a3",
        accountLabel: "Grok a3",
        plan: "Grok",
        routerAccountStatus: "error",
        windows: [],
        ...staleTimeout,
      },
    ];

    const tabs = buildHeaderStatusTabs(chipsFor(snaps, accounts));
    const a1 = tabs.find((t) => t.chip.key === "cliproxy:a1")!;
    const a2 = tabs.find((t) => t.chip.key === "cliproxy:a2")!;
    const a3 = tabs.find((t) => t.chip.key === "cliproxy:a3")!;

    expect(tileValueText(headerChipTileState(a1.chip, null))).toBe("Signed out");
    expect(headerChipAlertStateKey(a1.chip, null)).toBe("issue:auth:Signed out");
    // Auth failures carry their hold in refreshIssue.retryAt without advertising a transient retry countdown.
    expect(a1.chip.provider?.refreshIssue?.retryAt).toBe(NOW + 9 * MINUTE);
    expect(headerStatusFreshness(a1.chip, undefined, NOW)).toBe("Updated 11m ago");

    // Detail for vendor 401 keeps stale last-good 5h/Week bars alongside the red Signed out alert.
    const { container } = renderDetail(a1);
    expect(container.querySelector('[data-account-alert="issue"]')?.textContent).toContain("Signed out.");
    expect(container.querySelectorAll('[role="meter"]').length).toBe(2);

    // Non-auth timeout refreshIssue must NOT hide Signed out or Error into Idle / No limits.
    expect(tileValueText(headerChipTileState(a2.chip, null))).toBe("Signed out");
    expect(headerChipAlertStateKey(a2.chip, null)).toBe("error:Signed out");
    expect(headerStatusFreshness(a2.chip, undefined, NOW)).toContain("retrying in 2m");

    expect(tileValueText(headerChipTileState(a3.chip, null))).toBe("Error");
    expect(headerChipAlertStateKey(a3.chip, null)).toBe("error:Account unavailable");
  });

  it("keeps blocked, cooling (router vs Arc cooldown), settled 0% Idle, and spent model group states aligned between tile and detail", async () => {
    const accounts = await accountsFromOnboard([
      routerConnectionRow,
      {
        id: "cliproxy:a1",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a1", ref: REF.a1, type: "claude", label: "zero-settled", from: "cliproxy:default" },
      },
      {
        id: "cliproxy:a2",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a2", ref: REF.a2, type: "antigravity", label: "ag-partial", from: "cliproxy:default" },
      },
      {
        id: "cliproxy:a3",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a3", ref: REF.a3, type: "antigravity", label: "ag-all-spent", from: "cliproxy:default" },
      },
      {
        id: "cliproxy:a4",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a4", ref: REF.a4, type: "claude", label: "claude-cool", from: "cliproxy:default" },
      },
    ]);

    const snaps: ProviderUsageSnapshot[] = [
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a1",
        plan: "Claude Code",
        routerAccountStatus: "active",
        windows: [
          { label: "5h", usedPercent: 0 },
          { label: "Week", usedPercent: 0 },
        ],
        observedAt: NOW - MINUTE,
        lastSuccessAt: NOW - MINUTE,
      },
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a2",
        plan: "Antigravity",
        routerAccountStatus: "active",
        windows: [
          { label: "Gemini Models · 5h", usedPercent: 44, resetAt: NOW + HOUR, accountWide: false },
          {
            label: "Claude and GPT models · Week",
            usedPercent: 100,
            resetAt: NOW + 2 * DAY,
            blocked: true,
            retryAt: NOW + 2 * DAY,
            accountWide: false,
          },
        ],
        observedAt: NOW - MINUTE,
        lastSuccessAt: NOW - MINUTE,
      },
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a3",
        plan: "Antigravity",
        routerAccountStatus: "blocked",
        windows: [
          { label: "Gemini Models · Week", usedPercent: 100, blocked: true, retryAt: NOW + 2 * DAY, accountWide: false },
          { label: "Claude and GPT models · Week", usedPercent: 100, blocked: true, retryAt: NOW + 2 * DAY, accountWide: false },
        ],
        observedAt: NOW - MINUTE,
        lastSuccessAt: NOW - MINUTE,
      },
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        profileId: "cliproxy:a4",
        plan: "Claude Code",
        routerAccountStatus: "cooling",
        resting: { until: NOW + 25 * MINUTE, reason: "rate_limit" },
        windows: [],
        observedAt: NOW - MINUTE,
        lastSuccessAt: NOW - MINUTE,
      },
    ];

    const tabs = buildHeaderStatusTabs(chipsFor(snaps, accounts));
    const byKey = new Map(tabs.map((t) => [t.chip.key, t] as const));

    // Settled 0% windows read Idle (muted, no alert).
    const settled = byKey.get("cliproxy:a1")!;
    expect(tileValueText(headerChipTileState(settled.chip, null))).toBe("Idle");
    expect(resolveHeaderProviderAlert(settled.chip, null)).toBeNull();

    // One spent model group beside a serving group reads the serving meter (44%) with no red alert; detail still shows the blocked group bar.
    const partial = byKey.get("cliproxy:a2")!;
    expect(tileValueText(headerChipTileState(partial.chip, null))).toBe("44%");
    expect(resolveHeaderProviderAlert(partial.chip, null)).toBeNull();
    const partialDetail = renderDetail(partial);
    expect(partialDetail.container.textContent).toContain("Blocked");
    cleanup();

    // All model groups spent reads Blocked + retry caption + red alert.
    const allSpent = byKey.get("cliproxy:a3")!;
    const allSpentState = headerChipTileState(allSpent.chip, null);
    expect(tileValueText(allSpentState)).toBe("Blocked");
    expect(tileCaptionText(allSpentState, NOW)).toBe("back in 2d 0h");
    expect(headerChipAlertStateKey(allSpent.chip, null)).toBe("usage:red");

    // Router resting cooldown has empty profileId (no Clear cooldown); Arc cooldown overrides with profileId.
    const cool = byKey.get("cliproxy:a4")!;
    const routerPause = chipCooldown({}, cool.chip);
    expect(routerPause?.profileId).toBe("");
    expect(tileValueText(headerChipTileState(cool.chip, routerPause))).toBe("Paused");
    expect(tileCaptionText(headerChipTileState(cool.chip, routerPause), NOW)).toBe("back in 25m 00s");
    const arcCooldown = chipCooldown(
      { "cliproxy:a4": { profileId: "cliproxy:a4", provider: "cliproxy", label: "a4", until: NOW + HOUR, reason: "5h-limit" } },
      cool.chip,
    );
    expect(arcCooldown?.profileId).toBe("cliproxy:a4");
  });

  it("uses the unscoped router snapshot solely for router-level management-key errors/bans, never as a healthy empty or duplicate tile", async () => {
    const emptyRouterAccounts = await accountsFromOnboard([routerConnectionRow]);

    // Healthy router with 0 accounts -> no tiles at all.
    expect(chipsFor([unscopedHealthyRouterSnapshot()], emptyRouterAccounts)).toEqual([]);

    // Management key rejected (401) on router with 0 derived accounts -> surfaces one router alert tile with retryAt.
    const keyRejectedIssue = {
      reason: "auth" as const,
      severity: "error" as const,
      title: "Management key rejected",
      message: "CLIProxyAPI rejected the linked management key.",
      action: "review_setup" as const,
      actionLabel: "Open Accounts",
      detail: "HTTP 401",
      attention: true,
    };
    const keyRejectedSnap = unscopedHealthyRouterSnapshot({
      windows: [],
      error: "Management key rejected",
      issue: keyRejectedIssue,
      nextRefreshAt: NOW + 24 * HOUR,
      refreshIssue: {
        message: "Management key rejected",
        observedAt: NOW - MINUTE,
        retryAt: NOW + 24 * HOUR,
        issue: keyRejectedIssue,
      },
    });
    const alertChips = chipsFor([keyRejectedSnap], emptyRouterAccounts);
    expect(alertChips.map((c) => [c.key, c.name])).toEqual([["router:cliproxy", "CLIProxyAPI"]]);
    expect(tileValueText(headerChipTileState(alertChips[0]!, null))).toBe("Management key rejected");
    expect(alertChips[0]!.provider?.refreshIssue?.retryAt).toBe(NOW + 24 * HOUR);
    expect(headerStatusFreshness(alertChips[0]!, undefined, NOW)).toBe("Updated 1m ago");

    // When derived accounts exist on cold boot (no own snapshots yet), the failure carries onto their tiles with no extra combined router tile.
    const withDerived = await accountsFromOnboard(derivedOnboardRows.slice(0, 2));
    const coldStartChips = chipsFor([keyRejectedSnap], withDerived);
    expect(coldStartChips.map((c) => c.key)).toEqual(["cliproxy:a1"]);
    expect(tileValueText(headerChipTileState(coldStartChips[0]!, null))).toBe("Management key rejected");

    // Switched-off router hides even its management-key alert.
    const disabledRouter = await accountsFromOnboard([
      { ...routerConnectionRow, disabled: { until: null, setAt: NOW - HOUR } },
    ]);
    expect(chipsFor([keyRejectedSnap], disabledRouter)).toEqual([]);
  });

  it("renders derived account windows cleanly in AccountUsageSection (5h/Week bars, blocked retry, and stale Signed out note)", () => {
    const blockedSnap: ProviderUsageSnapshot = {
      provider: "cliproxy",
      displayName: "CLIProxyAPI",
      profileId: "cliproxy:a1",
      routerAccountStatus: "blocked",
      windows: [
        { label: "5h", usedPercent: 49, resetAt: NOW + 3 * HOUR },
        { label: "Week", usedPercent: 100, resetAt: NOW + 2 * DAY, blocked: true, retryAt: NOW + 2 * DAY },
      ],
      observedAt: NOW - MINUTE,
      lastSuccessAt: NOW - MINUTE,
    };
    const { container, rerender } = render(<AccountUsageSection snapshot={blockedSnap} />);
    expect(container.querySelectorAll('[role="meter"]').length).toBe(2);
    expect(container.textContent).toContain("Blocked");

    const staleSignedOutSnap: ProviderUsageSnapshot = {
      ...blockedSnap,
      routerAccountStatus: "needs-sign-in",
      stale: true,
      refreshIssue: { message: "Signed out", observedAt: NOW - MINUTE, retryAt: NOW + 10 * MINUTE },
    };
    rerender(<AccountUsageSection snapshot={staleSignedOutSnap} />);
    expect(container.textContent).toContain("Last known figures: the latest refresh did not get through (Signed out).");
    expect(container.querySelectorAll('[role="meter"]').length).toBe(2);
  });

  it("falls back to usageSnapshot.plan for a router Claude account's tier in the header pop-up when routerAccount.plan is absent", async () => {
    const accounts = await accountsFromOnboard([
      routerConnectionRow,
      {
        id: "cliproxy:a3",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        customName: "Claude Three",
        routerAccount: { prefix: "a3", ref: REF.a3, type: "claude", label: "claude-three", from: "cliproxy:default" },
      },
    ]);
    const tabs = buildHeaderStatusTabs(
      chipsFor(
        [
          {
            provider: "cliproxy",
            displayName: "CLIProxyAPI",
            profileId: "cliproxy:a3",
            plan: "Claude Max 20x",
            routerAccountStatus: "active",
            windows: [{ label: "5h", usedPercent: 12, resetAt: NOW + 3 * HOUR }],
            observedAt: NOW - MINUTE,
            lastSuccessAt: NOW - MINUTE,
          },
        ],
        accounts,
      ),
    );
    const a3Tab = tabs.find((tab) => tab.chip.key === "cliproxy:a3")!;
    expect(a3Tab.chip.routerAccount?.planName).toBe("Claude Max 20x");
    renderDetail(a3Tab);
    expect(screen.getByText("Claude Max 20x")).toBeTruthy();
  });

  it("surfaces each router account's own upstream Service status link in the header pop-up without cross-polluting sibling types or cliproxy", async () => {
    const accounts = await accountsFromOnboard([
      routerConnectionRow,
      {
        id: "cliproxy:a1",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a1", ref: REF.a1, type: "claude", label: "claude-main", from: "cliproxy:default" },
        catalogueLinks: { status: "https://status.claude.com/", terms: "https://www.anthropic.com/legal/commercial-terms" },
        catalogueAccount: { termsNote: "Upstream terms." },
      },
      {
        id: "cliproxy:a6",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a6", ref: REF.a6, type: "codex", label: "codex-main", plan: "plus", from: "cliproxy:default" },
        catalogueLinks: { status: "https://status.openai.com/" },
      },
      {
        id: "cliproxy:a8",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { prefix: "a8", ref: "ref-a8", type: "openai-compatibility", label: "custom-key", from: "cliproxy:default" },
      },
    ]);

    // Derived accounts must never pollute provider-wide cliproxy catalogueLinks or catalogueAccounts.
    expect(accounts.catalogueLinks?.cliproxy).toBeUndefined();
    expect(accounts.catalogueAccounts?.cliproxy).toBeUndefined();
    expect(accounts.catalogueLinksByProfile?.["cliproxy:a1"]?.status).toBe("https://status.claude.com/");
    expect(accounts.catalogueLinksByProfile?.["cliproxy:a6"]?.status).toBe("https://status.openai.com/");

    const tabs = buildHeaderStatusTabs(chipsFor(derivedSnapshots(), accounts));
    const a1Tab = tabs.find((tab) => tab.chip.key === "cliproxy:a1")!;
    const a6Tab = tabs.find((tab) => tab.chip.key === "cliproxy:a6")!;
    const a8Tab = tabs.find((tab) => tab.chip.key === "cliproxy:a8")!;

    const { unmount } = renderDetail(a1Tab);
    expect(screen.getByRole("link", { name: /Service status/i })).toHaveAttribute("href", "https://status.claude.com/");
    unmount();

    const { unmount: unmountA6 } = renderDetail(a6Tab);
    expect(screen.getByRole("link", { name: /Service status/i })).toHaveAttribute("href", "https://status.openai.com/");
    unmountA6();

    renderDetail(a8Tab);
    expect(screen.queryByRole("link", { name: /Service status/i })).toBeNull();
  });
});
