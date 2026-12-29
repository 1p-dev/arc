/** @vitest-environment jsdom */

/**
 * The provider status control's `readout` variant (private-repo/1p/plans/ui-shell/ B16,
 * B31): the segment the status corner's pill shows. The plug glyph, the
 * account count and a muted "ok"; the red alert state with its count; nothing
 * until the accounts have been read; and the same panel opening below it.
 * The data hooks are stubbed; the chip builder and the popover are real.
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import type { ProviderAccountCooldown, ProviderAccountIssue, ProviderUsageSnapshot } from "@/gateway/providerUsage";

// Every stubbed hook hands back the SAME objects on every render: the
// indicator keys effects on the gateway, the routing api and the usage data,
// and a fresh object per render would re-run them without end.
const state = vi.hoisted(() => {
  const noop = vi.fn();
  return {
    gateway: {
      request: vi.fn(async () => ({ ok: true, payload: { windows: [] } })),
      on: () => () => undefined,
    },
    gatewayStatus: { status: "connected" },
    routing: { getTable: vi.fn(async () => ({ providerOrder: [] })) },
    usage: { data: { updatedAt: 1, providers: [] }, refreshing: false, refetch: noop },
    cooldowns: { data: {}, refetch: noop },
    health: { data: { updatedAt: 1, issues: [] as unknown[] }, loading: false, refetch: noop },
    accountsHook: { data: null as unknown, loading: false, refetch: noop },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => state.gatewayStatus,
}));
vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => state.routing,
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderUsage: () => state.usage,
  useProviderAccounts: () => state.accountsHook,
  useProviderCooldownState: () => state.cooldowns,
  useProviderHealth: () => state.health,
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: () => undefined }));
vi.mock("@/components/PassthroughIndicator", () => ({
  useGatewayClients: () => null,
  PassthroughIndicatorView: () => null,
  PassthroughTabLabel: () => <span>Background</span>,
}));
vi.mock("@/components/ProviderDetailModal", () => ({
  ProviderDetailModal: () => null,
  providerStatusUrl: () => undefined,
}));

import { clearAccountCooldown } from "@/gateway/jobsApi";
import { ProviderStatusIndicator, STATUS_PANEL_WIDTH_CLASS } from "@/components/shell/provider-status/ProviderStatusIndicator";
import { useProviderStatus } from "@/components/shell/provider-status/useProviderStatus";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import { setChatPoolOnScreen } from "@/lib/chat-pool-on-screen";
import {
  PROVIDER_ALERT_MUTE_FOREVER,
  loadProviderAlertMutes,
  saveProviderAlertMutes,
} from "@/lib/provider-alert-mutes";

function account(provider: string, profileId: string): ProviderAccountsMap["byProfile"][string] {
  return { provider, profileId, profileSource: "oauth", email: `${profileId}@example.test`, fetchedAt: Date.now() };
}

function accounts(): ProviderAccountsMap {
  const claude = account("anthropic", "anthropic:default");
  const chatgpt = account("openai-codex", "openai-codex:default");
  return {
    byProvider: { anthropic: claude, "openai-codex": chatgpt },
    byProfile: { "anthropic:default": claude, "openai-codex:default": chatgpt },
    providerIds: ["anthropic", "openai-codex"],
  };
}

/** One Claude account and nothing else: the panel at its narrowest strip. */
function oneAccount(): ProviderAccountsMap {
  const claude = { ...account("anthropic", "anthropic:default"), customName: "Work" };
  return { byProvider: { anthropic: claude }, byProfile: { "anthropic:default": claude }, providerIds: ["anthropic"] };
}

function pausedFor(ms: number): Record<string, ProviderAccountCooldown> {
  return {
    "anthropic:default": {
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      until: Date.now() + ms,
      reason: "weekly-limit",
    },
  };
}

function signedOut(): ProviderAccountIssue {
  return {
    profileId: "anthropic:default",
    provider: "anthropic",
    label: "default",
    reason: "auth",
    severity: "error",
    title: "Signed out",
    message: "This account's sign-in has expired.",
    action: "reconnect",
    actionLabel: "Reconnect",
    attention: true,
    credentialType: "oauth",
    source: "oauth_refresh",
  };
}

function renderReadout() {
  return render(
    <MemoryRouter>
      <div data-pill>
        <ProviderStatusIndicator variant="readout" />
      </div>
    </MemoryRouter>,
  );
}

const segment = () => document.querySelector<HTMLButtonElement>("[data-shell-corner-readout='providers']");

beforeEach(() => {
  localStorage.clear();
  // jsdom lays nothing out and has no scrollIntoView; opening the panel brings the first alerting tile into view.
  Element.prototype.scrollIntoView = vi.fn();
});

/** Hand the hooks their fixtures as stable objects for this test. */
function arrange({
  accounts: map = null,
  issues = [] as ProviderAccountIssue[],
  cooldowns = {},
}: { accounts?: ProviderAccountsMap | null; issues?: ProviderAccountIssue[]; cooldowns?: Record<string, ProviderAccountCooldown> } = {}) {
  state.accountsHook = { data: map, loading: false, refetch: vi.fn() };
  state.health = { data: { updatedAt: 1, issues }, loading: false, refetch: vi.fn() };
  state.cooldowns = { data: cooldowns, refetch: vi.fn() };
}

afterEach(() => {
  cleanup();
});

describe("ProviderStatusIndicator readout", () => {
  it("renders nothing until the accounts have been read", () => {
    arrange();
    renderReadout();
    expect(segment()).toBeNull();
    expect(screen.queryByLabelText(/Provider status/)).toBeNull();
  });

  it("shows the plug glyph, the account count and a muted ok as a segment of the pill", () => {
    arrange({ accounts: accounts() });
    renderReadout();
    const trigger = segment()!;
    expect(trigger).not.toBeNull();
    expect(screen.getByLabelText("Provider status")).toBe(trigger);
    // A direct child of the pill: no wrapper, so the pill's edges reach it.
    expect(trigger.parentElement?.hasAttribute("data-pill")).toBe(true);
    expect(trigger.textContent).toBe("2 ok");
    expect(trigger.querySelector("svg")).not.toBeNull();
    for (const cls of ["h-full", "gap-[7px]", "pl-[var(--seg-pl,11px)]", "pr-[var(--seg-pr,11px)]", "text-xs", "font-medium", "tabular-nums", "hover:bg-accent"]) {
      expect(trigger.className, cls).toContain(cls);
    }
    expect(trigger.className).not.toContain("rounded-full");
    expect(trigger.className).not.toContain("bg-destructive");
    expect(trigger.className).not.toContain("topbar-frost");
    const ok = screen.getByText("ok");
    expect(ok.className).toContain("text-muted-foreground");
    expect(ok.className).toContain("font-normal");
  });

  it("takes the red alert state with the alert count", () => {
    arrange({ accounts: accounts(), issues: [signedOut()] });
    renderReadout();
    const trigger = segment()!;
    expect(trigger.textContent).toBe("1 alert");
    expect(trigger.className).toContain("bg-destructive");
    expect(trigger.className).toContain("text-destructive-foreground");
    expect(trigger.className).toContain("hover:bg-destructive/90");
    expect(trigger.className).not.toContain("hover:bg-accent");
    expect(screen.getByText("alert").className).toContain("text-destructive-foreground");
    expect(screen.getByLabelText("Provider status (1 alert)")).toBe(trigger);
    // The fill is the whole alert: no ripple, whose ring stood 2px outside a
    // middle segment as a square above and below the round pill.
    expect(trigger.querySelector("[data-alert-ripple]")).toBeNull();
    expect(trigger.className).not.toContain("alert-bell-flash");
  });

  it("is the round plug control in its corner variant, the form a phone shows, with a finger's reach", () => {
    arrange({ accounts: accounts() });
    render(
      <MemoryRouter>
        <ProviderStatusIndicator variant="corner" />
      </MemoryRouter>,
    );
    const trigger = screen.getByLabelText("Provider status");
    expect(trigger.className).toContain("shell-float");
    expect(trigger.className).toContain("w-8");
    // The plug the segment and the corner's menu show, at the row's stroke.
    const glyph = trigger.querySelector("svg")!;
    expect(glyph.getAttribute("class")).toContain("lucide-plug");
    expect(glyph.getAttribute("stroke-width")).toBe("1.75");
    expect(trigger.querySelector("[data-shell-touch-reach]")).not.toBeNull();
  });

  it("rings and shakes the round control for a new or changed alert, and stops when it is opened (B50)", () => {
    arrange({ accounts: accounts() });
    // A fresh element each time: React skips a rerender of the same one.
    const tree = () => (
      <MemoryRouter>
        <ProviderStatusIndicator variant="corner" />
      </MemoryRouter>
    );
    const { rerender } = render(tree());
    const ripple = () => document.querySelector<HTMLElement>("[data-alert-ripple]");
    const shake = () => document.querySelector<HTMLElement>(".alert-bell-icon-flash");
    expect(ripple()).toBeNull();

    // An alert appears: the ring and the shake, each a finite CSS animation
    // (index.css: three iterations), the ring its own span in the control.
    arrange({ accounts: accounts(), issues: [signedOut()] });
    rerender(tree());
    const trigger = screen.getByLabelText("Provider status (1 alert)");
    expect(trigger.className).toContain("bg-destructive");
    expect(trigger.className).not.toContain("alert-bell-flash");
    expect(ripple()).not.toBeNull();
    expect(ripple()!.className).toBe("alert-bell-ripple");
    expect(trigger.contains(ripple())).toBe(true);
    expect(shake()).not.toBeNull();
    const firstRipple = ripple();
    const firstShake = shake();

    // The alert changes: both are new elements, so the three beats replay.
    arrange({ accounts: accounts(), issues: [{ ...signedOut(), title: "Session revoked" }] });
    rerender(tree());
    expect(ripple()).not.toBeNull();
    expect(ripple()).not.toBe(firstRipple);
    expect(shake()).not.toBe(firstShake);

    // Between replays the control simply stays red: the motion is finite in
    // CSS (three iterations), the red fill is state. Opening the panel
    // acknowledges the alert, and nothing animates any more.
    expect(trigger.className).toContain("bg-destructive");
    fireEvent.click(trigger);
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
  });

  it("opens the status panel below the segment, rounded, as the corner's round trigger does", async () => {
    arrange({ accounts: accounts() });
    renderReadout();
    fireEvent.click(segment()!);
    const tabs = await screen.findByRole("tablist", { name: "Provider status" });
    expect(tabs).toBeTruthy();
    const panel = document.querySelector<HTMLElement>("[data-header-popover]")!;
    expect(panel).not.toBeNull();
    expect(panel.hasAttribute("data-shell-corner")).toBe(true);
    expect(panel.className).not.toContain("rounded-t-none");
    expect(segment()!.getAttribute("data-state")).toBe("open");
    // The corner's nub (B45), which Radix draws just outside the content: the
    // content does not clip, the tabs inside clip at the panel's rounding.
    expect(panel.querySelector("[data-popup-arrow]")).not.toBeNull();
    expect(panel.className).not.toContain("overflow-hidden");
    expect(tabs.closest<HTMLElement>("[data-header-popover] > div")!.className).toContain("rounded-[inherit]");
  });
});

/**
 * The provider strip (private-repo/1p/plans/ui-shell/ B61): the demo's segmented control.
 * Flat tiles on a recessed track with no borders or rings, the selected tile
 * lifted on the surface tier; the alert mute as a toggle in the selected
 * provider's header, keeping its labels and pressed state; and the unread dot
 * keyed on the alert, so a change of tab never replays its three beats.
 */
describe("the provider strip", () => {
  function renderOpenPanel() {
    const tree = () => (
      <MemoryRouter>
        <ProviderStatusIndicator variant="corner" />
      </MemoryRouter>
    );
    const view = render(tree());
    fireEvent.click(screen.getByLabelText(/^Provider status/));
    return { rerender: () => view.rerender(tree()) };
  }

  const claudeTitle = `${account("anthropic", "anthropic:default").email} · Claude · Direct`;
  // The tile's name: the account's own, by the one rule (here its email), its family and transport, then its state in words.
  const claudeTile = `${claudeTitle}, Signed out`;

  it("draws tiles without borders or rings, the selected one lifted on the surface tier", async () => {
    arrange({ accounts: accounts() });
    renderOpenPanel();
    const tablist = await screen.findByRole("tablist", { name: "Provider status" });
    expect(tablist.className).toContain("bg-sidebar");
    // 12px corners, concentric with the 9px tiles at the track's 3px inset;
    // each tile a snap point, so a scroll rests on a whole tile.
    expect(tablist.className).toContain("rounded-[12px]");
    expect(tablist.className).toContain("snap-mandatory");
    // The tiles are the track's only children: no mute row above them, no
    // chevron under the selected one.
    const tiles = Array.from(tablist.children) as HTMLElement[];
    expect(tiles.map((tile) => tile.getAttribute("role"))).toEqual(["tab", "tab", "tab"]);
    const [claude, chatgpt, background] = tiles;
    expect(claude!.getAttribute("aria-selected")).toBe("true");
    expect(claude!.className).toContain("bg-card");
    expect(claude!.className).toContain("shadow-surface");
    for (const tile of [chatgpt!, background!]) {
      expect(tile.className).not.toContain("shadow-surface");
      expect(tile.className).toContain("hover:bg-accent");
    }
    for (const tile of tiles) expect(tile.className).not.toMatch(/ring-1|ring-inset|\bborder\b/);
    for (const tile of tiles) expect(tile.className).toContain("snap-start");
    expect(background!.getAttribute("aria-label")).toBe("Background services");
  });

  it("keeps the alert mute as a toggle in the selected provider's header", async () => {
    arrange({ accounts: accounts(), issues: [signedOut()] });
    renderOpenPanel();
    // Opening the panel selects the alerting provider and marks its alert seen.
    expect(await screen.findByRole("tab", { name: `${claudeTile}, alert seen` })).toBeTruthy();
    const toggle = screen.getByRole("button", { name: `Mute ${claudeTitle} alerts permanently` });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    // The visible word starts the accessible name (WCAG 2.5.3).
    expect(toggle.textContent).toBe("Mute");
    // A current alert, seen or not, shows the speaker in the alert red.
    expect(toggle.querySelector("svg")!.getAttribute("class")).toContain("text-red-700");

    toggle.focus();
    fireEvent.click(toggle);
    const pressed = screen.getByRole("button", { name: `Unmute ${claudeTitle} alerts` });
    expect(pressed).toBe(toggle);
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    expect(pressed.textContent).toBe("Unmute");
    expect(pressed.className).toContain("bg-sidebar-primary");
    expect(document.activeElement).toBe(pressed);
    // The tile shows the exception, and stays red: health is not the mute.
    const tile = screen.getByRole("tab", { name: `${claudeTile}, alerts muted` });
    expect(tile.className).toContain("text-red-700");
    expect(tile.querySelector("svg.lucide-volume-x")).not.toBeNull();

    // Unmuting a current alert re-applies the seen state, so it does not ring again.
    fireEvent.click(pressed);
    expect(screen.getByRole("tab", { name: `${claudeTile}, alert seen` })).toBeTruthy();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("marks an alert that arrives while the panel is open with a dot a change of tab does not replay", async () => {
    arrange({ accounts: accounts() });
    const { rerender } = renderOpenPanel();
    await screen.findByRole("tablist", { name: "Provider status" });
    expect(document.querySelector("[data-alert-dot]")).toBeNull();

    arrange({ accounts: accounts(), issues: [signedOut()] });
    rerender();
    const dot = document.querySelector<HTMLElement>("[data-alert-dot]");
    expect(dot).not.toBeNull();
    expect(dot!.className).toContain("alert-dot-pulse");
    expect(dot!.getAttribute("aria-label")).toBe("Alert");

    // Choosing another tile re-renders every tile. The dot is the same
    // element, so its three beats (index.css) do not play again.
    const chatgpt = screen.getAllByRole("tab")[1]!;
    fireEvent.mouseDown(chatgpt, { button: 0 });
    expect(chatgpt.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector("[data-alert-dot]")).toBe(dot);
  });

  it("fills a track too narrow for every tile with whole tiles", async () => {
    // jsdom has no layout: the track gets a phone's width and no stylesheet,
    // so no inset or gap. 200px cannot hold all three 96px tiles, so the
    // arrows lie over its ends and the whole tiles fit between them: 200px
    // less 32px a side is 136px, one tile, which takes all of it. No tile is
    // left cut beside an arrow.
    const width = vi
      .spyOn(Element.prototype, "clientWidth", "get")
      .mockImplementation(function (this: Element) {
        return this.getAttribute("role") === "tablist" ? 200 : 0;
      });
    try {
      arrange({ accounts: accounts() });
      renderOpenPanel();
      const tablist = await screen.findByRole("tablist", { name: "Provider status" });
      await waitFor(() => {
        const tiles = Array.from(tablist.children) as HTMLElement[];
        expect(tiles).toHaveLength(3);
        for (const tile of tiles) expect(tile.style.flexBasis).toBe("136px");
      });
    } finally {
      width.mockRestore();
    }
  });

  it("opens with the strip at its start, the account with a warning selected but not scrolled to", async () => {
    // Frank, 25 Nov 2026: the strip "should always start with the item on the far left ... it's often stuck to the
    // current warning messaged provider", and "the warning item can still be selected, but put the scroll in the first
    // position". jsdom has neither scrollIntoView nor a scroll position: both are watched instead.
    const intoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: intoView });
    const startedAt: Element[] = [];
    const left = vi.spyOn(Element.prototype, "scrollLeft", "set").mockImplementation(function (this: Element, value: number) {
      if (value === 0) startedAt.push(this);
    });
    try {
      arrange({ accounts: accounts(), cooldowns: pausedFor(3_600_000) });
      renderOpenPanel();
      const tablist = await screen.findByRole("tablist", { name: "Provider status" });
      await waitFor(() => expect(startedAt).toContain(tablist));
      expect(screen.getByRole("tab", { name: /paused/ })).toHaveAttribute("aria-selected", "true");
      expect(intoView).not.toHaveBeenCalled();
      // At the start there is nothing to the left, so no left arrow covers the first tile.
      expect(screen.queryByLabelText("Scroll status tabs left")).toBeNull();
    } finally {
      left.mockRestore();
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });
});

/**
 * The redrawn panel (2026-11-14, Frank: "a proper redesign of this, as you did with the other one", and "with less
 * providers in the top this shows a huge vertical column of text where paused is"): its width never follows the
 * number of tiles, a tile says its state in words, a pause is a red line with a quiet Clear cooldown rather than a
 * bordered box, and the footer leads to the Accounts page by its new name.
 */
describe("the redrawn provider panel", () => {
  function openPanel() {
    render(
      <MemoryRouter>
        <ProviderStatusIndicator variant="corner" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByLabelText(/^Provider status/));
  }

  const panel = () => document.querySelector<HTMLElement>("[data-provider-status-panel]")!;

  it("keeps one width however many tiles the strip holds", async () => {
    for (const map of [oneAccount(), accounts()]) {
      arrange({ accounts: map });
      openPanel();
      await screen.findByRole("tablist", { name: "Provider status" });
      // A fixed class, never an inline width worked out from the tiles: two tiles made a two-tile-wide panel.
      expect(panel().className).toContain(STATUS_PANEL_WIDTH_CLASS);
      expect(panel().style.width).toBe("");
      cleanup();
    }
    expect(STATUS_PANEL_WIDTH_CLASS).toBe("w-[min(44.5rem,calc(100vw-1rem))]");
  });

  it("says a paused account's state on its tile and its pause as one red line with Clear cooldown, not a box", async () => {
    arrange({ accounts: oneAccount(), cooldowns: pausedFor((42 * 3600 + 5 * 60) * 1000) });
    openPanel();
    const tile = await screen.findByRole("tab", { name: /^Work · Claude · Direct, paused, back in 1d 18h/ });
    expect(tile.querySelector("[data-tile-value]")!.textContent).toBe("Paused");
    expect(tile.textContent).toContain("back in 1d 18h");
    // No slash-joined figures and no placeholder dot on any tile.
    for (const each of screen.getAllByRole("tab")) expect(each.textContent).not.toMatch(/\d\/\d|·/);

    const line = document.querySelector<HTMLElement>('[data-account-alert="cooldown"]')!;
    expect(line).not.toBeNull();
    expect(line.textContent).toContain("Paused, over its usage limit. Back in 1d 18h.");
    // Red text on the popover: no border, no fill, no tint, and no Notice around it.
    expect(line.className).toContain("text-[hsl(var(--tone-danger-fg))]");
    expect(line.className).not.toMatch(/\bborder|\bbg-|shadow/);
    expect(line.closest("[data-notice]")).toBeNull();
    const clear = screen.getByRole("button", { name: "Clear cooldown" });
    expect(line.contains(clear)).toBe(true);
    expect(clear.className).not.toMatch(/\bborder\b/);
    fireEvent.click(clear);
    await waitFor(() => expect(clearAccountCooldown).toHaveBeenCalledWith(state.gateway, "anthropic:default"));
  });

  it("names the selected account as the account window does, with its status", async () => {
    arrange({ accounts: oneAccount() });
    openPanel();
    await screen.findByRole("tablist", { name: "Provider status" });
    const detail = document.querySelector<HTMLElement>("[data-account-detail]")!;
    expect(detail.querySelector("[data-account-name]")!.textContent).toBe("Work");
    // The provider and the email follow a name of the operator's own.
    expect(detail.textContent).toContain("Claude");
    expect(detail.textContent).toContain(oneAccount().byProfile["anthropic:default"]!.email!);
    expect(screen.getByRole("button", { name: /Mute Work · Claude · Direct alerts permanently/ })).toBeTruthy();
  });

  it("leads to the Accounts page as Manage accounts", async () => {
    arrange({ accounts: accounts() });
    openPanel();
    const link = await screen.findByRole("link", { name: /Manage accounts/ });
    expect(link.textContent).toBe("Manage accounts →");
    expect(link.getAttribute("href")).toBe("/admin/accounts");
    expect(screen.queryByText(/Manage providers/)).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh provider status" })).toBeTruthy();
  });
});

/**
 * The strip's order (Frank, 2026-11-15): active accounts first, as one list, and the panel opening on the first of
 * them. The order is held while the panel is open and taken again when it reopens or a refresh lands, so no tile
 * moves under the operator's eye.
 */
describe("active accounts first", () => {
  const defaultUsage = state.usage;
  afterEach(() => {
    state.usage = defaultUsage;
  });

  /** Two Claude accounts, Work before Personal in the usual order. */
  function twoClaude(): ProviderAccountsMap {
    const work = { ...account("anthropic", "anthropic:work"), customName: "Work" };
    const personal = { ...account("anthropic", "anthropic:personal"), customName: "Personal" };
    return {
      byProvider: { anthropic: personal },
      byProfile: { "anthropic:work": work, "anthropic:personal": personal },
      providerIds: ["anthropic"],
    };
  }

  /** Each account's 5h window at this percentage. */
  function used(work: number, personal: number, refreshing = false) {
    state.usage = {
      data: {
        updatedAt: 1,
        providers: [
          ["anthropic:work", work],
          ["anthropic:personal", personal],
        ].map(([profileId, usedPercent]) => ({
          provider: "anthropic",
          displayName: "Claude",
          profileId,
          windows: [{ label: "5h", usedPercent }],
        })),
      },
      refreshing,
      refetch: vi.fn(),
    } as unknown as typeof state.usage;
  }

  const tree = () => (
    <MemoryRouter>
      <ProviderStatusIndicator variant="corner" />
    </MemoryRouter>
  );
  const names = () => screen.getAllByRole("tab").map((tab) => tab.getAttribute("aria-label")!.split(",")[0]);
  const selected = () => screen.getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true");
  // The trigger, not the strip, which is labelled "Provider status" too.
  const toggle = () => fireEvent.click(screen.getByRole("button", { name: /^Provider status/ }));

  it("puts an active account ahead of an idle one and opens on it", async () => {
    arrange({ accounts: twoClaude() });
    used(0, 40);
    render(tree());
    toggle();
    await screen.findByRole("tablist", { name: "Provider status" });
    expect(names()).toEqual(["Personal · Claude · Direct", "Work · Claude · Direct", "Background services"]);
    expect(selected()!.getAttribute("aria-label")).toBe("Personal · Claude · Direct, 40% of 5h used");
  });

  it("holds the order while the panel is open, and takes the new one when it reopens", async () => {
    arrange({ accounts: twoClaude() });
    used(0, 40);
    const view = render(tree());
    toggle();
    await screen.findByRole("tablist", { name: "Provider status" });

    // Work starts and Personal goes quiet while the operator looks: the tiles say so, and stay where they are.
    used(30, 0);
    view.rerender(tree());
    expect(names()).toEqual(["Personal · Claude · Direct", "Work · Claude · Direct", "Background services"]);
    expect(screen.getByRole("tab", { name: "Work · Claude · Direct, 30% of 5h used" })).toBeTruthy();
    expect(selected()!.getAttribute("aria-label")).toBe("Personal · Claude · Direct, idle");

    toggle();
    toggle();
    await screen.findByRole("tablist", { name: "Provider status" });
    expect(names()).toEqual(["Work · Claude · Direct", "Personal · Claude · Direct", "Background services"]);
    expect(selected()!.getAttribute("aria-label")).toBe("Work · Claude · Direct, 30% of 5h used");
  });

  it("takes the new order once a refresh the operator asked for has landed, keeping the account on show", async () => {
    arrange({ accounts: twoClaude() });
    used(0, 40);
    const view = render(tree());
    toggle();
    await screen.findByRole("tablist", { name: "Provider status" });

    fireEvent.click(screen.getByRole("button", { name: "Refresh provider status" }));
    used(0, 40, true);
    view.rerender(tree());
    used(30, 0);
    view.rerender(tree());
    expect(names()).toEqual(["Work · Claude · Direct", "Personal · Claude · Direct", "Background services"]);
    // Personal was on show before the refresh and stays on show, now second.
    expect(selected()!.getAttribute("aria-label")).toBe("Personal · Claude · Direct, idle");
  });
});

/**
 * Two sign-ins on one computer, each in a home of its own: two tiles that both bore the computer's name and the
 * other home's "7% left", selected together. Each home is its own tile, with its own state, selection and name.
 */
describe("two sign-ins on one computer", () => {
  const defaultUsage = state.usage;
  let consoleError: MockInstance<typeof console.error> | undefined;
  afterEach(() => {
    state.usage = defaultUsage;
    consoleError?.mockRestore();
  });

  /** usage.status's entries for the computer, in the runtime's shape: its own home read, the new home not yet. */
  function twoHomes(now: number): ProviderUsageSnapshot[] {
    const hour = 3_600_000;
    const computer = { harness: "antigravity", nodeId: "node-wsl", computerName: "work-linux", projectIds: ["proj-1p"] };
    return [
      {
        provider: "antigravity",
        displayName: "Google · work-linux",
        profileId: "google-antigravity:node-wsl",
        plan: "Google AI Ultra",
        windows: [
          { label: "Gemini Models · 5h", usedPercent: 0, resetAt: now + 4 * hour, accountWide: false },
          { label: "Gemini Models · Week", usedPercent: 93, resetAt: now + 48 * hour, accountWide: false },
          { label: "Claude and GPT models · 5h", usedPercent: 0, resetAt: now + 5 * hour, accountWide: false },
          { label: "Claude and GPT models · Week", usedPercent: 100, resetAt: now + 120 * hour, accountWide: false, blocked: true },
        ],
        observedAt: now - 300_000,
        lastSuccessAt: now - 300_000,
        signIn: { ...computer, agentIds: ["agy-pc"], status: "signed-in", email: "first@example.com", emailTold: true, quotaStatus: "ok" },
      },
      {
        provider: "antigravity",
        displayName: "Google · work-linux (~/local-d1)",
        profileId: "google-antigravity:node-wsl~local-d1",
        windows: [],
        signIn: { ...computer, home: "local-d1", agentIds: ["agy-d1"], status: "signed-in", email: "second@example.com", emailTold: true },
      },
    ];
  }

  it("gives each home its own tile, value, selection and detail, with no React key shared", async () => {
    consoleError = vi.spyOn(console, "error");
    arrange({ accounts: { byProvider: {}, byProfile: {}, providerIds: [] } });
    state.usage = {
      data: { updatedAt: 1, providers: twoHomes(Date.now()) },
      refreshing: false,
      refetch: vi.fn(),
    } as unknown as typeof state.usage;
    render(
      <MemoryRouter>
        <ProviderStatusIndicator variant="corner" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Provider status/ }));
    await screen.findByRole("tablist", { name: "Provider status" });

    const tiles = screen.getAllByRole("tab").slice(0, -1);
    // Opening the panel marks the near-limit alert seen; the name and the state are what count here.
    expect(tiles.map((tile) => tile.getAttribute("aria-label")!.replace(/, alert seen$/, ""))).toEqual([
      "work-linux · Google, 7% of Gemini Models · Week left",
      "work-linux (~/local-d1) · Google, not reported",
    ]);
    // The face leads with the home, which a 96px tile still shows when it cuts the name short.
    expect(tiles.map((tile) => tile.textContent)).toEqual(["work-linux7% left", "~/local-d1 · work-linuxNot reported"]);
    expect(new Set(tiles.map((tile) => tile.getAttribute("data-status-tab-value"))).size).toBe(2);
    expect(tiles.map((tile) => tile.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    const detailNames = () =>
      Array.from(document.querySelectorAll("[data-account-detail] [data-account-name]"), (name) => name.textContent);
    expect(detailNames()).toEqual(["work-linux"]);

    fireEvent.mouseDown(tiles[1]!, { button: 0 });
    expect(tiles.map((tile) => tile.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    expect(detailNames()).toEqual(["work-linux (~/local-d1)"]);
    expect(document.querySelector("[data-account-detail]")!.textContent).toContain("Quota not reported by this computer yet.");

    const sharedKey = consoleError.mock.calls.filter((call: unknown[]) => String(call[0]).includes("same key"));
    expect(sharedKey).toEqual([]);
  });
});

describe("ProviderStatusIndicator chat-header readout with Player One Trial (T-1208)", () => {
  it("renders the chat header readout and opens the panel for a Player One Trial account even if usage.status omits displayName", async () => {
    const trialAccount: ProviderAccountsMap["byProfile"][string] = {
      provider: "player-one-trial",
      profileId: "player-one-trial:plan-free-trial",
      profileSource: "api_key",
      customName: "Player One · Free trial",
      accountKind: "included",
      extensionStatus: "installed",
      headerChipMode: "usage",
      providerDisplay: {
        displayName: "Player One AI",
        logo: "player-one-provider",
        familyId: "Player One",
      },
      fetchedAt: Date.now(),
    };
    const trialAccounts: ProviderAccountsMap = {
      byProvider: { "player-one-trial": trialAccount },
      byProfile: { "player-one-trial:plan-free-trial": trialAccount },
      profiles: {
        "player-one-trial:plan-free-trial": {
          id: "player-one-trial:plan-free-trial",
          provider: "player-one-trial",
          type: "api_key",
          customName: "Player One · Free trial",
          accountKind: "included",
          extensionStatus: "installed",
          headerChipMode: "usage",
        },
      },
      usageKinds: {
        "player-one-trial": { usageKind: "cpa-key-billing", displayName: "Player One AI" },
      },
      providerIds: ["player-one-trial"],
      headerChipModes: { "player-one-trial": "usage" },
      providerDisplays: {
        "player-one-trial": {
          displayName: "Player One AI",
          logo: "player-one-provider",
          familyId: "Player One",
        },
      },
    };
    const now = Date.now();
    // Reproduce the exact trial-instance usage.status snapshot (displayName omitted).
    state.usage = {
      data: {
        updatedAt: now,
        providers: [
          {
            provider: "player-one-trial",
            windows: [{ label: "Trial allowance", usedPercent: 2.37 }],
            plan: "Player One AI trial",
            usageKind: "cpa-key-billing",
            profileId: "player-one-trial:plan-free-trial",
            accountLabel: "Player One · Free trial",
            observedAt: now,
            lastSuccessAt: now,
          } as unknown as never,
        ],
      },
      refreshing: false,
      refetch: vi.fn(),
    };
    arrange({ accounts: trialAccounts });

    renderReadout();
    const trigger = segment()!;
    expect(trigger).not.toBeNull();
    expect(trigger).toHaveTextContent("1 ok");

    fireEvent.click(trigger);
    await screen.findByRole("tablist", { name: "Provider status" });
    expect(
      screen.getByRole("tab", {
        name: "Player One · Free trial · Player One AI · Direct, 98% of Trial allowance left",
      }),
    ).toBeTruthy();
    expect(screen.getAllByText("98% left").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Player One AI trial")).toBeTruthy();
  });

  it("widens named machine sign-in pop-over tabs so the full name renders without truncation and keeps computer in header subtitle", async () => {
    const now = Date.now();
    const prevUsage = state.usage;
    try {
      state.usage = {
        data: {
          updatedAt: now,
          providers: [
            {
              provider: "antigravity",
              displayName: "Google · work-linux",
              profileId: "google-antigravity:node-wsl",
              plan: "Google AI Ultra",
              windows: [{ label: "Gemini Models · Week", usedPercent: 95 }],
              signIn: {
                harness: "antigravity",
                nodeId: "node-wsl",
                computerName: "work-linux",
                customName: "Antigravity d1",
                agentIds: ["agy-1"],
                email: "d1@example.com",
              },
            } as unknown as ProviderUsageSnapshot,
            {
              provider: "antigravity",
              displayName: "Google · work-win",
              profileId: "google-antigravity:node-win",
              plan: "Google AI Ultra",
              windows: [{ label: "Gemini Models · Week", usedPercent: 10 }],
              signIn: {
                harness: "antigravity",
                nodeId: "node-win",
                computerName: "work-win",
                agentIds: ["agy-win"],
                email: "win@example.com",
              },
            } as unknown as ProviderUsageSnapshot,
          ],
        },
        refreshing: false,
        refetch: vi.fn(),
      };
      arrange({ accounts: { byProvider: {}, byProfile: {}, profiles: {}, providerIds: [] } });

      renderReadout();
      fireEvent.click(segment()!);
      await screen.findByRole("tablist", { name: "Provider status" });

      const namedTab = document.querySelector<HTMLElement>(
        '[data-status-tab-value="provider:antigravity:node-wsl"]',
      )!;
      const unnamedTab = document.querySelector<HTMLElement>(
        '[data-status-tab-value="provider:antigravity:node-win"]',
      )!;

      // Named tab widens naturally and never truncates its label.
      expect(namedTab.dataset.tileWide).toBe("true");
      expect(namedTab.className).toContain("flex-[1_0_auto]");
      const namedLabel = namedTab.querySelector("[data-tile-name]") as HTMLElement;
      expect(namedLabel.textContent).toBe("Antigravity d1");
      expect(namedLabel.className).toContain("whitespace-nowrap");
      expect(namedLabel.className).not.toContain("truncate");

      // Unnamed tab keeps the compact 96px floor and truncation.
      expect(unnamedTab.dataset.tileWide).toBeUndefined();
      expect(unnamedTab.className).toContain("flex-[1_0_96px]");
      const unnamedLabel = unnamedTab.querySelector("[data-tile-name]") as HTMLElement;
      expect(unnamedLabel.textContent).toBe("work-win");
      expect(unnamedLabel.className).toContain("truncate");

      // Active detail header shows the custom name as title and keeps computer + email in subtitle.
      expect(document.querySelector("[data-account-name]")?.textContent).toBe("Antigravity d1");
      expect(document.querySelector("[data-account-subtitle]")?.textContent).toBe(
        "Google\u00a0· work-linux\u00a0· d1@example.com",
      );
    } finally {
      state.usage = prevUsage;
    }
  });
});

describe("the tiles' order by the chat's account pool", () => {
  const owner = Symbol("test chat");
  const pool = (id: string, accountOrder: string[]) => ({ id, name: id, isDefault: id === "default", accountOrder, strategy: { kind: "inherit" } });
  const answerPools = (answer: () => unknown) =>
    state.gateway.request.mockImplementation((async (method: string) =>
      method === "pools.list" ? answer() : { ok: true, payload: { windows: [] } }) as never);
  const pools = (local: string[]) => ({
    ok: true,
    payload: { defaultPoolId: "default", pools: [pool("default", ["anthropic:default", "openai-codex:default"]), pool("local", local)] },
  });

  afterEach(() => {
    act(() => setChatPoolOnScreen(owner, null));
    state.gateway.request.mockImplementation(async () => ({ ok: true, payload: { windows: [] } }));
  });

  it("starts with that pool's accounts, and after a failed read holds still until the panel closes", async () => {
    arrange({ accounts: accounts() });
    setChatPoolOnScreen(owner, { chat: "c1", poolId: "local" });
    answerPools(() => pools(["openai-codex:default"]));
    const { result } = renderHook(() => useProviderStatus(), { wrapper: MemoryRouter });
    const order = () => result.current.chips.map((chip) => chip.profileId);
    await waitFor(() => expect(order()).toEqual(["openai-codex:default", "anthropic:default"]));

    const failedRead = vi.fn(() => ({ ok: false, error: { message: "the pools can't be read" } }));
    answerPools(failedRead);
    await act(async () => result.current.handleOpenChange(true));
    expect(failedRead).toHaveBeenCalled();
    expect(order()).toEqual(["openai-codex:default", "anthropic:default"]);
    await act(async () => result.current.handleOpenChange(false));
    await waitFor(() => expect(order()).toEqual(["anthropic:default", "openai-codex:default"]));
  });

  it("follows a changed pool while the panel is closed, and moves nothing while it is open", async () => {
    arrange({ accounts: accounts() });
    setChatPoolOnScreen(owner, { chat: "c1", poolId: "local" });
    answerPools(() => pools(["openai-codex:default"]));
    const { result } = renderHook(() => useProviderStatus(), { wrapper: MemoryRouter });
    const order = () => result.current.chips.map((chip) => chip.profileId);
    await waitFor(() => expect(order()).toEqual(["openai-codex:default", "anthropic:default"]));

    answerPools(() => pools(["anthropic:default"]));
    await act(async () => markModelCatalogChanged());
    await waitFor(() => expect(order()).toEqual(["anthropic:default", "openai-codex:default"]));

    await act(async () => result.current.handleOpenChange(true));
    answerPools(() => pools(["openai-codex:default"]));
    await act(async () => markModelCatalogChanged());
    expect(order()).toEqual(["anthropic:default", "openai-codex:default"]);
    await act(async () => result.current.handleOpenChange(false));
    await waitFor(() => expect(order()).toEqual(["openai-codex:default", "anthropic:default"]));
  });
});

describe("accounts switched off in their router stay out of the panel and its counts", () => {
  const prevUsage = state.usage;

  afterEach(() => {
    state.usage = prevUsage;
  });

  it("omits a router-disabled account from tiles, ok count, and alert count, and brings its tile back when switched on again", async () => {
    const harbour: ProviderAccountsMap["byProfile"][string] = {
      provider: "anthropic",
      profileId: "anthropic:via:cliproxy:a1",
      profileSource: "oauth",
      customName: "Harbour",
      email: "harbour@example.com",
      fetchedAt: Date.now(),
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "ref-a1",
        label: "CLIProxyAPI",
      },
    };
    const driftOff: ProviderAccountsMap["byProfile"][string] = {
      provider: "anthropic",
      profileId: "anthropic:via:cliproxy:a5",
      profileSource: "oauth",
      customName: "Drift",
      email: "drift@example.com",
      fetchedAt: Date.now(),
      disabledInRouter: true,
      routerPaused: true,
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a5",
        ref: "ref-a5",
        label: "CLIProxyAPI",
      },
    };

    const activeSnap: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:via:cliproxy:a1",
      viaLabel: "CLIProxyAPI",
      status: "active",
      observedAt: Date.now(),
      lastSuccessAt: Date.now(),
      windows: [{ label: "5h", usedPercent: 28 }],
    };
    const offSnap: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:via:cliproxy:a5",
      viaLabel: "CLIProxyAPI",
      status: "disabled",
      error: "Disabled in CLIProxyAPI",
      stale: false,
      windows: [],
    };

    state.usage = {
      data: { updatedAt: Date.now(), providers: [activeSnap, offSnap] },
      refreshing: false,
      refetch: vi.fn(),
    };
    arrange({
      accounts: {
        byProvider: { anthropic: harbour },
        byProfile: { [harbour.profileId!]: harbour, [driftOff.profileId!]: driftOff },
        profiles: {
          [harbour.profileId!]: { id: harbour.profileId!, provider: "anthropic", customName: "Harbour", via: harbour.via },
          [driftOff.profileId!]: {
            id: driftOff.profileId!,
            provider: "anthropic",
            customName: "Drift",
            via: driftOff.via,
            disabledInRouter: true,
            routerPaused: true,
          },
        },
        providerIds: ["anthropic"],
      },
    });

    const view = renderReadout();
    const trigger = segment()!;
    // Drift is off in its router: not counted in the readout and does not trigger an alert.
    expect(trigger.textContent).toBe("1 ok");
    expect(trigger.className).not.toContain("bg-destructive");

    fireEvent.click(trigger);
    await screen.findByRole("tablist", { name: "Provider status" });
    expect(document.querySelector('[data-status-tab-value="provider:anthropic:via:cliproxy:a1"]')).not.toBeNull();
    expect(document.querySelector('[data-status-tab-value="provider:anthropic:via:cliproxy:a5"]')).toBeNull();

    // Switch Drift back on in the router: its tile comes back and the readout counts both accounts.
    const driftOn: ProviderAccountsMap["byProfile"][string] = {
      ...driftOff,
      disabledInRouter: undefined,
      routerPaused: undefined,
    };
    const onSnap: ProviderUsageSnapshot = {
      ...offSnap,
      status: "active",
      error: undefined,
      observedAt: Date.now(),
      lastSuccessAt: Date.now(),
      windows: [{ label: "5h", usedPercent: 14 }],
    };
    state.usage = {
      data: { updatedAt: Date.now(), providers: [activeSnap, onSnap] },
      refreshing: false,
      refetch: vi.fn(),
    };
    arrange({
      accounts: {
        byProvider: { anthropic: harbour },
        byProfile: { [harbour.profileId!]: harbour, [driftOn.profileId!]: driftOn },
        profiles: {
          [harbour.profileId!]: { id: harbour.profileId!, provider: "anthropic", customName: "Harbour", via: harbour.via },
          [driftOn.profileId!]: { id: driftOn.profileId!, provider: "anthropic", customName: "Drift", via: driftOn.via },
        },
        providerIds: ["anthropic"],
      },
    });

    view.rerender(
      <MemoryRouter>
        <div data-pill>
          <ProviderStatusIndicator variant="readout" />
        </div>
      </MemoryRouter>,
    );

    expect(segment()!.textContent).toBe("2 ok");
    expect(document.querySelector('[data-status-tab-value="provider:anthropic:via:cliproxy:a5"]')).not.toBeNull();
  });
});

describe("saved alert mutes follow a provider that gains a display name", () => {
  const prevUsage = state.usage;

  afterEach(() => {
    state.usage = prevUsage;
  });

  function arrangeSingleOpenCodeGoError() {
    const snap: ProviderUsageSnapshot = {
      provider: "opencode-go",
      displayName: "",
      profileId: "opencode-go:default",
      status: "error",
      error: "Account unavailable",
      windows: [],
    };
    state.usage = {
      data: { updatedAt: 1, providers: [snap] },
      refreshing: false,
      refetch: vi.fn(),
    };
    arrange({
      accounts: {
        byProvider: {},
        byProfile: {},
        profiles: {
          "opencode-go:default": { id: "opencode-go:default", provider: "opencode-go", type: "api_key" },
        },
        providerIds: ["opencode-go"],
        headerChipModes: { "opencode-go": "usage" },
      },
    });
  }

  it("keeps and re-keys a permanent mute saved under the raw provider id", async () => {
    saveProviderAlertMutes({ "opencode-go": PROVIDER_ALERT_MUTE_FOREVER });
    arrangeSingleOpenCodeGoError();

    const { result } = renderHook(() => useProviderStatus(), { wrapper: MemoryRouter });
    expect(result.current.chips.map((chip) => chip.key)).toEqual(["OpenCode Go"]);
    expect(result.current.hasProviderAlert).toBe(false);
    expect(result.current.mutedAlertCount).toBe(1);
    expect(result.current.alertMutes).toEqual({ "OpenCode Go": PROVIDER_ALERT_MUTE_FOREVER });
    await waitFor(() =>
      expect(loadProviderAlertMutes()).toEqual({ "OpenCode Go": PROVIDER_ALERT_MUTE_FOREVER }),
    );
  });

  it("keeps and re-keys a state-scoped mute saved under the raw provider id", async () => {
    saveProviderAlertMutes({ "opencode-go": "error:Account unavailable" });
    arrangeSingleOpenCodeGoError();

    const { result } = renderHook(() => useProviderStatus(), { wrapper: MemoryRouter });
    expect(result.current.hasProviderAlert).toBe(false);
    expect(result.current.mutedAlertCount).toBe(1);
    await waitFor(() =>
      expect(loadProviderAlertMutes()).toEqual({ "OpenCode Go": "error:Account unavailable" }),
    );
  });
});
