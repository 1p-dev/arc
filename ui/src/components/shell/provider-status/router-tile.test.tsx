/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderAccountsMap } from "@/gateway/jobsApi";
import { invalidateProviderAccounts, loadProviderAccounts } from "@/gateway/providerAccounts";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { sanitizeTileAccountLabel } from "@/lib/accountPoolDisplay";
import {
  buildHeaderChips,
  buildHeaderStatusTabs,
  chipCooldown,
  headerChipAlertStateKey,
  headerChipSuppliesUsage,
  resolveHeaderProviderAlert,
  type HeaderStatusTab,
} from "./header-chips";
import { AccountStatusDetail } from "./AccountStatusDetail";
import { ProviderStatusTileFace } from "./StatusTileFace";
import { headerChipTileState, tileCaptionText, tileValueText } from "./tile-state";

const gwState = vi.hoisted(() => ({
  request: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: gwState.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ status: "connected", request: gwState.request }),
}));

const NOW = Date.parse("2026-12-04T05:00:00Z");
const HOUR = 3_600_000;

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

function renderDetail(tab: HeaderStatusTab, opts: { uses?: Array<{ kind: "chat"; phrase: "in_your_plan" | "plan_can_cost_extra" }> } = {}) {
  const cooled = chipCooldown({}, tab.chip, NOW);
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
        uses={opts.uses}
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

beforeEach(() => {
  gwState.request.mockReset();
  gwState.toast.success.mockReset();
  gwState.toast.error.mockReset();
  gwState.toast.info.mockReset();
});

afterEach(() => {
  cleanup();
  invalidateProviderAccounts();
});

describe("P4-2 header usage tiles: standard per-profile snapshots for direct & via CLIProxyAPI accounts", () => {
  it("renders separate ordinary tiles for direct and via CLIProxyAPI accounts (never merged), with clean tile faces and Through CLIProxyAPI in the popup only", async () => {
    const accounts = await accountsFromOnboard([
      {
        id: "anthropic:direct-main",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Work Direct",
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          email: "direct@example.com",
          planLabel: "Claude Max 20x",
          fetchedAt: NOW,
        },
      },
      {
        id: "anthropic:via:cliproxy:a1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Studio · via CLIProxyAPI",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "a1",
          label: "CLIProxyAPI",
        },
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          email: "studio@example.com",
          planLabel: "Claude Pro",
          fetchedAt: NOW,
        },
      },
      {
        id: "google-antigravity:via:cliproxy:a2",
        provider: "google-antigravity",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        catalogueLinks: {
          status: "https://aistudio.google.com/status",
          docs: "https://antigravity.google/docs",
          terms: "https://antigravity.google/terms",
        },
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "a2",
          label: "CLIProxyAPI",
        },
        account: {
          provider: "google-antigravity",
          profileSource: "oauth",
          email: "ag@example.com",
          planLabel: "Google AI Ultra",
          fetchedAt: NOW,
        },
      },
    ]);

    const providers: ProviderUsageSnapshot[] = [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:direct-main",
        status: "active",
        observedAt: NOW,
        lastSuccessAt: NOW,
        windows: [
          { label: "5h", usedPercent: 18 },
          { label: "Week", usedPercent: 42 },
        ],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaLabel: "CLIProxyAPI",
        status: "active",
        observedAt: NOW,
        lastSuccessAt: NOW,
        windows: [
          { label: "5h", usedPercent: 64 },
          { label: "Week", usedPercent: 30 },
        ],
      },
      {
        provider: "google-antigravity",
        displayName: "Google Antigravity",
        profileId: "google-antigravity:via:cliproxy:a2",
        viaLabel: "CLIProxyAPI",
        status: "active",
        observedAt: NOW,
        lastSuccessAt: NOW,
        windows: [{ label: "Week", usedPercent: 25 }],
      },
    ];

    const chips = buildHeaderChips({
      providers,
      accounts,
      ollamaTokens: null,
      grokTokens: null,
      now: NOW,
    });

    expect(chips.map((c) => c.profileId)).toEqual([
      "anthropic:direct-main",
      "anthropic:via:cliproxy:a1",
      "google-antigravity:via:cliproxy:a2",
    ]);
    expect(chips.every((c) => headerChipSuppliesUsage(c))).toBe(true);

    const tabs = buildHeaderStatusTabs(chips);
    const directTab = tabs[0]!;
    const viaClaudeTab = tabs[1]!;
    const viaAgTab = tabs[2]!;

    // Tile faces: clean names with NO `via CLIProxyAPI` clutter and ZERO raw `via:cliproxy:a1` IDs.
    expect(directTab.label).toBe("Work Direct");
    expect(viaClaudeTab.label).toBe("Studio");
    expect(viaAgTab.label).toBe("ag@example.com");
    // Hover titles cleanly distinguish Direct vs via CLIProxyAPI and upstream family.
    expect(directTab.title).toBe("Work Direct · Claude · Direct");
    expect(viaClaudeTab.title).toBe("Studio · Claude · via CLIProxyAPI");
    expect(viaAgTab.title).toBe("ag@example.com · Antigravity · via CLIProxyAPI");

    const { container } = render(
      <div>
        {tabs.map((tab) => (
          <div key={tab.value} data-test-tile={tab.chip.profileId}>
            <ProviderStatusTileFace
              tab={tab}
              state={headerChipTileState(tab.chip, null)}
              now={NOW}
              selected={false}
              alertStateKey={null}
              muteMode="none"
            />
          </div>
        ))}
      </div>,
    );

    expect(container.textContent).not.toContain("via CLIProxyAPI");
    expect(container.textContent).not.toContain("Through CLIProxyAPI");
    expect(container.textContent).not.toContain("via:cliproxy:");
    expect(container.querySelector('[data-test-tile="anthropic:direct-main"]')?.textContent).toContain("42%");
    expect(container.querySelector('[data-test-tile="anthropic:via:cliproxy:a1"]')?.textContent).toContain("64%");
    expect(container.querySelector('[data-test-tile="google-antigravity:via:cliproxy:a2"]')?.textContent).toContain("25%");

    // Detail popup for the via CLIProxyAPI tile shows `Through CLIProxyAPI` cleanly.
    cleanup();
    const { container: detailContainer } = renderDetail(viaClaudeTab, {
      uses: [{ kind: "chat", phrase: "in_your_plan" }],
    });
    expect(detailContainer.querySelector("[data-account-subtitle]")?.textContent).toContain("Through CLIProxyAPI");
    expect(detailContainer.textContent).not.toContain("via:cliproxy:a1");

    // Detail popup for the direct tile shows `Direct` cleanly.
    cleanup();
    const { container: directDetailContainer } = renderDetail(directTab, {
      uses: [{ kind: "chat", phrase: "in_your_plan" }],
    });
    expect(directDetailContainer.querySelector("[data-account-subtitle]")?.textContent).toContain("Direct");

    // Detail popup for google-antigravity renders Service status link pointing to Google's status page.
    cleanup();
    renderDetail(viaAgTab, { uses: [{ kind: "chat", phrase: "in_your_plan" }] });
    expect(screen.getByRole("link", { name: /Service status/i })).toHaveAttribute(
      "href",
      "https://aistudio.google.com/status",
    );
  });

  it("strips raw internal via:<adapter>:<prefix> tokens and trailing via suffixes from tile labels", () => {
    expect(sanitizeTileAccountLabel("Studio · via CLIProxyAPI")).toBe("Studio");
    expect(sanitizeTileAccountLabel("Claude (via CLIProxyAPI)")).toBe("Claude");
    expect(sanitizeTileAccountLabel("anthropic:via:cliproxy:a1")).toBeUndefined();
    expect(sanitizeTileAccountLabel("via:cliproxy:a1")).toBeUndefined();
    expect(sanitizeTileAccountLabel("Sam via:cliproxy:a1")).toBe("Sam");
  });

  it("preserves Signed out and Error from snapshot status even when refreshIssue is present, and reads active windowless accounts as Idle", () => {
    const signedOutChip = buildHeaderChips({
      providers: [
        {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:via:cliproxy:a3",
          viaLabel: "CLIProxyAPI",
          status: "needs-sign-in",
          refreshIssue: { message: "transient 502", observedAt: NOW },
          windows: [],
        },
      ],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
      now: NOW,
    })[0]!;

    expect(resolveHeaderProviderAlert(signedOutChip, null)).toEqual({ kind: "error", error: "Signed out" });
    expect(headerChipTileState(signedOutChip, null)).toEqual({ kind: "signed-out" });

    const idleActiveChip = buildHeaderChips({
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: "openai-codex:via:cliproxy:a4",
          viaLabel: "CLIProxyAPI",
          status: "active",
          observedAt: NOW,
          lastSuccessAt: NOW,
          windows: [],
        },
      ],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
      now: NOW,
    })[0]!;

    expect(headerChipTileState(idleActiveChip, null)).toEqual({ kind: "idle" });
    expect(tileValueText(headerChipTileState(idleActiveChip, null))).toBe("Idle");
  });

  it("surfaces plain routerHolds note + reset time + confirm button when Clear cooldown hits a router-side hold", async () => {
    const retryAt = NOW + 2 * HOUR;
    const accounts = await accountsFromOnboard([
      {
        id: "anthropic:via:cliproxy:a1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Studio",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "a1",
          label: "CLIProxyAPI",
        },
      },
    ]);

    const [chip] = buildHeaderChips({
      providers: [
        {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:via:cliproxy:a1",
          viaLabel: "CLIProxyAPI",
          status: "cooling",
          externalCooldown: { until: retryAt, reason: "rate_limit" },
          windows: [{ label: "5h", usedPercent: 100 }],
        },
      ],
      accounts,
      ollamaTokens: null,
      grokTokens: null,
      now: NOW,
    });
    const [tab] = buildHeaderStatusTabs([chip!]);
    const cooled = chipCooldown({}, chip!, NOW);
    const state = headerChipTileState(chip!, cooled);
    expect(tileValueText(state)).toBe("Paused");
    expect(tileCaptionText(state, NOW)).toBe("back in 2h 0m");

    gwState.request
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          ok: true,
          cleared: ["anthropic:via:cliproxy:a1"],
          routerHolds: [
            {
              profileId: "anthropic:via:cliproxy:a1",
              routerStillHolding: true,
              retryAt,
              note: "CLIProxyAPI is still holding this account on a vendor 429.",
              requiresConfirm: true,
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: { ok: true, cleared: ["anthropic:via:cliproxy:a1"], routerHolds: [] },
      });

    renderDetail(tab!);
    fireEvent.click(screen.getByRole("button", { name: /Clear cooldown/i }));

    await waitFor(() =>
      expect(screen.getByText(/CLIProxyAPI is still holding this account on a vendor 429\./i)).toBeInTheDocument(),
    );
    expect(gwState.request).toHaveBeenCalledWith("cooldowns.clear", {
      profileId: "anthropic:via:cliproxy:a1",
    });

    // Confirm clearing on the router side sends confirm: true.
    fireEvent.click(screen.getByRole("button", { name: /Clear in CLIProxyAPI/i }));
    await waitFor(() =>
      expect(gwState.request).toHaveBeenCalledWith("cooldowns.clear", {
        profileId: "anthropic:via:cliproxy:a1",
        confirm: true,
      }),
    );
  });
});

describe("router-switched-off accounts leave the header panel", () => {
  const via = (prefix: string) => ({
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  });

  it("hides an account switched off in its router while keeping active, cooling, at-limit, and signed-out tiles", async () => {
    const accounts = await accountsFromOnboard([
      {
        id: "anthropic:via:cliproxy:a1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Harbour",
        via: via("a1"),
        account: { provider: "anthropic", profileSource: "oauth", email: "harbour@example.com", planLabel: "Claude Pro", fetchedAt: NOW },
      },
      {
        id: "anthropic:via:cliproxy:a2",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Breeze",
        via: via("a2"),
        account: { provider: "anthropic", profileSource: "oauth", email: "breeze@example.com", planLabel: "Claude Pro", fetchedAt: NOW },
      },
      {
        id: "openai-codex:via:cliproxy:a3",
        provider: "openai-codex",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Lantern",
        via: via("a3"),
        account: { provider: "openai-codex", profileSource: "oauth", email: "lantern@example.com", planLabel: "ChatGPT Plus", fetchedAt: NOW },
      },
      {
        id: "google-antigravity:via:cliproxy:a4",
        provider: "google-antigravity",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Cove",
        via: via("a4"),
        account: { provider: "google-antigravity", profileSource: "oauth", email: "cove@example.com", planLabel: "Google AI Pro", fetchedAt: NOW },
      },
      {
        id: "anthropic:via:cliproxy:a5",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Drift",
        via: via("a5"),
        disabledInRouter: true,
        routerPaused: true,
        account: { provider: "anthropic", profileSource: "oauth", email: "drift@example.com", planLabel: "Claude Pro", fetchedAt: NOW },
      },
    ]);

    const providers: ProviderUsageSnapshot[] = [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        viaLabel: "CLIProxyAPI",
        status: "active",
        observedAt: NOW,
        lastSuccessAt: NOW,
        windows: [{ label: "5h", usedPercent: 34 }],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a2",
        viaLabel: "CLIProxyAPI",
        status: "cooling",
        externalCooldown: { until: NOW + 25 * 60_000, reason: "rate_limit" },
        observedAt: NOW,
        lastSuccessAt: NOW,
        windows: [],
      },
      {
        provider: "openai-codex",
        displayName: "ChatGPT",
        profileId: "openai-codex:via:cliproxy:a3",
        viaLabel: "CLIProxyAPI",
        status: "blocked",
        limitsReached: true,
        observedAt: NOW,
        lastSuccessAt: NOW,
        windows: [{ label: "5h", usedPercent: 100, blocked: true, retryAt: NOW + 3 * HOUR }],
      },
      {
        provider: "google-antigravity",
        displayName: "Google Antigravity",
        profileId: "google-antigravity:via:cliproxy:a4",
        viaLabel: "CLIProxyAPI",
        status: "needs-sign-in",
        observedAt: NOW,
        windows: [],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a5",
        viaLabel: "CLIProxyAPI",
        status: "disabled",
        error: "Disabled in CLIProxyAPI",
        stale: false,
        windows: [],
      },
    ];

    const chips = buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });
    expect(chips.map((c) => c.profileId)).toEqual([
      "anthropic:via:cliproxy:a1",
      "anthropic:via:cliproxy:a2",
      "openai-codex:via:cliproxy:a3",
      "google-antigravity:via:cliproxy:a4",
    ]);

    // Also hidden before usage.status arrives (onboard.status alone marks it off in router).
    const beforeUsage = buildHeaderChips({ providers: [], accounts, ollamaTokens: null, grokTokens: null, now: NOW });
    expect(beforeUsage.map((c) => c.profileId)).not.toContain("anthropic:via:cliproxy:a5");

    // Also hidden when usage.status arrives before onboard.status with status: "disabled" on a router snapshot.
    const beforeAccounts = buildHeaderChips({ providers, accounts: null, ollamaTokens: null, grokTokens: null, now: NOW });
    expect(beforeAccounts.map((c) => c.profileId)).not.toContain("anthropic:via:cliproxy:a5");
    expect(beforeAccounts.map((c) => c.profileId)).toHaveLength(4);
  });

  it("emits no tile for a provider when every account of that provider is switched off in its router", async () => {
    const accounts = await accountsFromOnboard([
      {
        id: "google-antigravity:via:cliproxy:a1",
        provider: "google-antigravity",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Drift",
        via: via("a1"),
        disabledInRouter: true,
        routerPaused: true,
        account: { provider: "google-antigravity", profileSource: "oauth", email: "drift@example.com", fetchedAt: NOW },
      },
      {
        id: "xai:via:cliproxy:a2",
        provider: "xai",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Meadow",
        via: via("a2"),
        disabledInRouter: true,
        routerPaused: true,
        account: { provider: "xai", profileSource: "oauth", email: "meadow@example.com", fetchedAt: NOW },
      },
    ]);

    const providers: ProviderUsageSnapshot[] = [
      {
        provider: "google-antigravity",
        displayName: "Google Antigravity",
        profileId: "google-antigravity:via:cliproxy:a1",
        viaLabel: "CLIProxyAPI",
        status: "disabled",
        error: "Disabled in CLIProxyAPI",
        windows: [],
      },
      {
        provider: "xai",
        displayName: "Grok",
        profileId: "xai:via:cliproxy:a2",
        viaLabel: "CLIProxyAPI",
        status: "disabled",
        error: "Disabled in CLIProxyAPI",
        windows: [],
      },
    ];

    const chips = buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });
    expect(chips).toEqual([]);
  });

  it("distinguishes other disabled shapes: keeps vendor-suspended, lapsed timed disables, and not-used-in-arc tiles", async () => {
    const accounts = await accountsFromOnboard([
      // Vendor-suspended router account: CLIProxyAPI also marks it disabled, but vendor suspension outranks it.
      {
        id: "google-antigravity:via:cliproxy:a6",
        provider: "google-antigravity",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Suspended Cove",
        via: via("a6"),
        disabledInRouter: true,
        routerPaused: true,
        suspendedByProvider: { appealUrl: "https://example.test/appeal" },
        account: { provider: "google-antigravity", profileSource: "oauth", email: "suspended@example.com", fetchedAt: NOW },
      },
      // Timed Arc disable whose deadline has passed: keeps its tile even if a stale snapshot still says disabled.
      {
        id: "anthropic:via:cliproxy:a7",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Resumed Pine",
        via: via("a7"),
        disabled: { until: NOW - 1, setAt: NOW - HOUR },
        account: { provider: "anthropic", profileSource: "oauth", email: "pine@example.com", fetchedAt: NOW },
      },
      // Not used in Arc (not paused in router): keeps its own "Not used in Arc" tile state.
      {
        id: "openai-codex:via:cliproxy:a8",
        provider: "openai-codex",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Manual Ridge",
        via: via("a8"),
        uses: { arc: { allowed: false, default: "off" } },
        account: { provider: "openai-codex", profileSource: "oauth", email: "ridge@example.com", fetchedAt: NOW },
      },
      // Active Arc disable (turned off in Arc): stays hidden.
      {
        id: "anthropic:via:cliproxy:a9",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        accountKind: "subscription",
        customName: "Off in Arc",
        via: via("a9"),
        disabled: { until: null, setAt: NOW - HOUR },
        account: { provider: "anthropic", profileSource: "oauth", email: "off@example.com", fetchedAt: NOW },
      },
    ]);

    const providers: ProviderUsageSnapshot[] = [
      {
        provider: "google-antigravity",
        displayName: "Google Antigravity",
        profileId: "google-antigravity:via:cliproxy:a6",
        viaLabel: "CLIProxyAPI",
        status: "disabled",
        error: "Disabled in CLIProxyAPI",
        windows: [],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a7",
        viaLabel: "CLIProxyAPI",
        status: "disabled",
        error: "Usage not read: turned off",
        windows: [],
      },
      {
        provider: "openai-codex",
        displayName: "ChatGPT",
        profileId: "openai-codex:via:cliproxy:a8",
        viaLabel: "CLIProxyAPI",
        status: "disabled",
        error: "Usage not read: not used in Arc",
        windows: [],
      },
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a9",
        viaLabel: "CLIProxyAPI",
        status: "disabled",
        error: "Usage not read: turned off",
        windows: [],
      },
    ];

    const chips = buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });
    expect(chips.map((c) => c.profileId)).toEqual([
      "google-antigravity:via:cliproxy:a6",
      "anthropic:via:cliproxy:a7",
      "openai-codex:via:cliproxy:a8",
    ]);
    const manualChip = chips.find((c) => c.profileId === "openai-codex:via:cliproxy:a8")!;
    expect(headerChipTileState(manualChip, null)).toEqual({ kind: "not-used-in-arc" });
  });
});
