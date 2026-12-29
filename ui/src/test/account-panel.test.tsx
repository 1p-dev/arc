/** @vitest-environment jsdom */

/**
 * The account panel (Frank, 2026-11-15: the person's card opens the Admin hubs mockup B's side panel in place of the
 * small menu): it opens from the card, holds everything the old account menu held (the contact card, Admin's
 * Overview, Runtime, Accounts, Agent Models, Usage, Resources, the Player One dashboard, Help, Log out) plus Sharing,
 * Vault and the theme, Log out runs the sign-out, and it closes on Escape, a press outside and a pick, with focus
 * back on the card. On a phone it is a full-height sheet with 44px targets. The card's sign-out wiring against the
 * auth server is sign-out-end-session.test.tsx; the hints' reads are admin-hubs.test.tsx.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  signInMode: null as "password" | "platform" | null,
  theme: "light" as string | undefined,
  setTheme: vi.fn(),
  saveConfig: vi.fn(),
  clearAllDeviceTokens: vi.fn(),
  disconnect: vi.fn(),
  devMode: false,
}));

vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({ settings: { siteName: "Acme", helpUrl: "https://help.example.test/" }, ready: true, update: vi.fn() }),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ enabled: true }) }));
vi.mock("@/contexts/DevModeContext", () => ({ useDevMode: () => ({ devMode: state.devMode }) }));
vi.mock("@/contexts/DevelopmentModeContext", () => ({
  DEVELOPMENT_ENABLED: false,
  useDevelopmentMode: () => ({ developmentMode: false }),
}));
vi.mock("@/hooks/usePromptCaptureEnabled", () => ({ usePromptCaptureEnabled: () => ({ enabled: false }) }));
vi.mock("@/lib/sign-in-mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sign-in-mode")>()),
  useSignInMode: () => state.signInMode,
}));
vi.mock("next-themes", () => ({ useTheme: () => ({ theme: state.theme, setTheme: state.setTheme }) }));
// The hints read the runtime and have their own tests; here a hint is its key.
vi.mock("@/pages/admin/hub/tile-hints", () => ({
  TileHintFor: ({ pageKey }: { pageKey: string }) => <span data-tile-hint-for={pageKey} />,
}));
vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  isDirectMode: () => true,
  saveConfig: state.saveConfig,
}));
vi.mock("@/gateway/device-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/device-identity")>()),
  clearAllDeviceTokens: state.clearAllDeviceTokens, // secret-scan-ok: a mocked function, not a token
}));

import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { ADMIN_NAV, type NavNode } from "@/components/nav/nav-tree";
import { SidebarAccountSheet } from "@/components/sidebar/SidebarAccountSheet";
import {
  ACCOUNT_PANEL_ROW_KEYS,
  ACCOUNT_PANEL_TILE_KEYS,
  accountPanelPages,
} from "@/components/sidebar/account-panel/account-panel-pages";
import { PANEL_NUB_REACH_PX } from "@/components/sidebar/account-panel/account-panel-place";
import { defaultConfig } from "@/gateway/settings";

const CARD_PATH = "/manage/contacts?list=list_main&contact=op-card";
/** The sidebar's right edge in the desktop renders: the aside's box. */
const EDGE = 272;

function renderCard({ drawer = false, navigate = vi.fn(), onNavigate = vi.fn() } = {}) {
  render(
    <MemoryRouter>
      <aside data-sidebar-navigation-scope>
        <SidebarAccountSheet
          drawer={drawer}
          userAvatar={<span>AE</span>}
          operatorName="Ada Example"
          operatorDescription="Head of AI"
          operatorCardPath={CARD_PATH}
          gateway={{ disconnect: state.disconnect } as never}
          onOpen={navigate}
          onNavigate={onNavigate}
        >
          <button type="button">Ada Example</button>
        </SidebarAccountSheet>
      </aside>
      <button type="button">Elsewhere</button>
    </MemoryRouter>,
  );
  return { navigate, onNavigate, card: screen.getByRole("button", { name: /Ada Example/ }) };
}

async function openPanel(card: HTMLElement) {
  fireEvent.click(card);
  return screen.findByRole("dialog", { name: "Your account" });
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  state.signInMode = null;
  state.theme = "light";
  state.devMode = false;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const right = this.hasAttribute("data-sidebar-navigation-scope") ? EDGE : 0;
    return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right, width: right, height: 0, toJSON: () => ({}) } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  state.setTheme.mockReset();
  state.saveConfig.mockReset();
  state.clearAllDeviceTokens.mockReset();
  state.disconnect.mockReset();
});

describe("the pages it offers", () => {
  it("takes six tiles from the Admin tree's most-used pages, and Runtime and the Overview as rows", () => {
    const nodes = new Map<string, NavNode>();
    const walk = (list: readonly NavNode[]) => list.forEach((node) => { nodes.set(node.key, node); if (node.children) walk(node.children); });
    walk(ADMIN_NAV);
    expect(ACCOUNT_PANEL_TILE_KEYS).toHaveLength(6);
    for (const key of ACCOUNT_PANEL_TILE_KEYS) expect(nodes.get(key)?.common, key).toBe(true);
    const { tiles, rows } = accountPanelPages(ADMIN_NAV);
    expect(tiles.map((page) => page.to)).toEqual([
      "/admin/accounts",
      "/admin/routing",
      "/admin/usage",
      "/admin/agent-sharing",
      "/admin/vault",
      "/admin/resources",
    ]);
    expect(rows.map((page) => page.to)).toEqual(["/admin/gateway", "/admin"]);
    expect(rows).toHaveLength(ACCOUNT_PANEL_ROW_KEYS.length);
  });

  it("leaves out a page the gated tree does not hold, rather than showing it dead", () => {
    const tree = ADMIN_NAV.map((node) => ({ ...node, children: node.children?.filter((page) => page.key !== "admin-vault") }));
    expect(accountPanelPages(tree).tiles.map((page) => page.key)).not.toContain("admin-vault");
  });
});

describe("opening it from the app rail", () => {
  const windowHeight = window.innerHeight;
  afterEach(() => {
    window.innerHeight = windowHeight;
  });

  /** The rail's foot: his entry ends 12.5px before the strip does, is 64px tall and ends 8px above the window's foot, or below it in a very low window. */
  function renderOnRail({ height = 900, belowFoot = 0, drawer = false } = {}) {
    const open = vi.fn();
    const at = { belowFoot };
    window.innerHeight = height;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const right = this.hasAttribute("data-app-rail") ? RAIL_STRIP_PX.desktop : this.textContent === "Ada" ? RAIL_STRIP_PX.desktop - 12.5 : 0;
      const bottom = this.textContent === "Ada" ? window.innerHeight - 8 + at.belowFoot : 0;
      const top = bottom ? bottom - 64 : 0;
      return { x: 0, y: top, top, left: 0, bottom, right, width: right, height: bottom - top, toJSON: () => ({}) } as DOMRect;
    });
    render(
      <MemoryRouter>
        <nav data-app-rail="desktop">
          <SidebarAccountSheet
            drawer={drawer}
            userAvatar={<span>AE</span>}
            operatorName="Ada Example"
            operatorCardPath={CARD_PATH}
            gateway={{ disconnect: state.disconnect } as never}
            onOpen={open}
          >
            <button type="button">Ada</button>
          </SidebarAccountSheet>
        </nav>
      </MemoryRouter>,
    );
    return { open, at, entry: screen.getByRole("button", { name: "Ada" }) };
  }
  // Not by ":scope >": jsdom's selector engine can't read it on an element with Radix's id (":r0:").
  const nubOf = (panel: HTMLElement) => ([...panel.children].find((child) => child.matches("[data-popup-arrow]")) ?? null) as SVGElement | null;
  /** The nub's point in the window: the panel starts 8px down, and the nub is 10px tall as it is laid out. */
  const pointsAt = (panel: HTMLElement) => 8 + Number.parseFloat(nubOf(panel)!.style.top) + 5;

  it("points at the middle of the entry with the menus' nub, and follows it when the window's height changes", async () => {
    const { entry } = renderOnRail();
    const panel = await openPanel(entry);
    expect(pointsAt(panel)).toBe(900 - 8 - 32);
    // Nothing clips the nub, and what scrolls starts below the panel's round corners.
    expect(panel).toHaveClass("rounded-[20px]", "pt-4");
    expect(panel).not.toHaveClass("overflow-hidden");
    window.innerHeight = 640;
    fireEvent(window, new Event("resize"));
    expect(pointsAt(panel)).toBe(640 - 8 - 32);
  });

  it("has no nub where it would leave the panel's straight side, and gets it back when there is room", async () => {
    const { at, entry } = renderOnRail({ height: 420, belowFoot: 30 });
    const panel = await openPanel(entry);
    expect(nubOf(panel)).toBeNull();
    at.belowFoot = 0;
    window.innerHeight = 900;
    fireEvent(window, new Event("resize"));
    expect(pointsAt(panel)).toBe(900 - 8 - 32);
  });

  it("has no nub on a phone, where the sheet covers the entry", async () => {
    const { entry } = renderOnRail({ drawer: true });
    expect(nubOf(await openPanel(entry))).toBeNull();
  });

  it("stands clear of the rail's edge with the nub touching it, over a page dimmed from the same edge, and a page picked in it goes straight to whoever opened it", async () => {
    const { open, entry } = renderOnRail();
    const panel = await openPanel(entry);
    const expectedLeft = RAIL_STRIP_PX.desktop + PANEL_NUB_REACH_PX;
    expect(panel.style.left).toBe(`${expectedLeft}px`);
    expect(expectedLeft).toBeGreaterThan(RAIL_STRIP_PX.desktop);
    expect(expectedLeft - PANEL_NUB_REACH_PX).toBe(RAIL_STRIP_PX.desktop);
    expect(panel.style.maxWidth).toBe(`calc(100vw - ${expectedLeft + 8}px)`);
    expect(document.querySelector<HTMLElement>("[data-player-one-modal-layer] > div:not([role='dialog'])")!.style.left).toBe(`${RAIL_STRIP_PX.desktop}px`);
    fireEvent.click(within(panel).getByRole("link", { name: "Usage" }));
    expect(open).toHaveBeenCalledWith("/admin/usage");
  });
});

describe("opening it from the card", () => {
  it("is a dialog the card controls, beside the sidebar's edge on the desktop, the dim starting at that edge", async () => {
    const { card } = renderCard();
    expect(card).toHaveAttribute("aria-haspopup", "dialog");
    expect(card).toHaveAttribute("aria-expanded", "false");
    const panel = await openPanel(card);
    expect(card).toHaveAttribute("aria-expanded", "true");
    expect(card.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel).toHaveAttribute("data-presentation", "desktop");
    expect(panel.style.left).toBe(`${EDGE + 8}px`);
    expect(panel.style.width).toBe("400px");
    // The nub is the app rail's: from the sidebar's card the panel is as it was.
    expect(panel.querySelector("[data-popup-arrow]")).toBeNull();
    const overlay = document.querySelector<HTMLElement>("[data-player-one-modal-layer] > div:not([role='dialog'])")!;
    expect(overlay.style.left).toBe(`${EDGE}px`);
    // Focus is inside it.
    expect(panel.contains(document.activeElement)).toBe(true);
  });

  it("keeps every item of the old account menu, each where it led, and adds Sharing, Vault and the theme", async () => {
    state.signInMode = "platform";
    const { card } = renderCard();
    const panel = await openPanel(card);
    const href = (name: RegExp | string) => within(panel).getByRole("link", { name }).getAttribute("href");
    expect(href("Open your contact card")).toBe(CARD_PATH);
    expect(href(/^Admin overview/)).toBe("/admin");
    expect(href(/^Runtime/)).toBe("/admin/gateway");
    expect(href("Accounts & Pools")).toBe("/admin/accounts");
    expect(href("Routing & Models")).toBe("/admin/routing");
    expect(href("Usage")).toBe("/admin/usage");
    expect(href("Resources")).toBe("/admin/resources");
    expect(href("Sharing")).toBe("/admin/agent-sharing");
    expect(href("Vault")).toBe("/admin/vault");
    expect(href(/^Dashboard/)).toBe("https://dashboard.1p.dev");
    expect(within(panel).getByRole("button", { name: "Help" })).toBeInTheDocument();
    expect(within(panel).getByRole("group", { name: "Theme" })).toBeInTheDocument();
    // Log out is the last control, after a divider, in the muted tone.
    const controls = within(panel).getAllByRole("button");
    const logOut = within(panel).getByRole("button", { name: "Log out" });
    expect(controls.at(-1)).toBe(logOut);
    expect(logOut.previousElementSibling?.tagName).toBe("HR");
    expect(logOut.className).toContain("text-muted-foreground");
    expect(logOut.className).not.toMatch(/destructive/);
  });

  it("keeps Log out in sight: the person and Admin scroll, the foot does not", async () => {
    const { card } = renderCard();
    const panel = await openPanel(card);
    const body = panel.querySelector("[data-account-panel-body]")!;
    const foot = panel.querySelector("[data-account-panel-foot]")!;
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("flex-1");
    expect(foot.className).toContain("shrink-0");
    expect(body.contains(foot)).toBe(false);
    expect(foot.contains(within(panel).getByRole("button", { name: "Log out" }))).toBe(true);
    expect(body.contains(panel.querySelector("[data-account-panel-admin]"))).toBe(true);
  });

  it.each([
    ["on the desktop", false],
    ["on a phone", true],
  ])("stands its text on square, opaque fills clear of the round corners, so that it keeps ClearType on Windows, %s", async (_where, drawer) => {
    const { card } = renderCard({ drawer });
    const panel = await openPanel(card);
    expect(panel).toHaveClass("pt-4", "pb-4");
    // A clip at the round corners would take it away again.
    expect(panel).not.toHaveClass("overflow-hidden");
    for (const part of ["body", "foot"]) {
      const box = panel.querySelector(`[data-account-panel-${part}]`)!;
      expect(box).toHaveClass("bg-background");
      expect(box.className).not.toMatch(/rounded|\bp[tb]-4\b/);
      expect(box).not.toHaveAttribute("style");
    }
    // Close touches the top of what scrolls, so its keyboard ring is drawn inside it, and a finger's 44px (32 and 12)
    // all lie below that edge.
    const close = within(panel).getByRole("button", { name: "Close" });
    expect(close).toHaveClass("focus-visible:outline-offset-[-2px]");
    expect(close.querySelector("[data-shell-touch-reach]")).toHaveClass("top-0", "-bottom-3");
  });

  it("gives each tile its hub's live hint, by the page's key", async () => {
    const { card } = renderCard();
    const panel = await openPanel(card);
    for (const tile of panel.querySelectorAll("[data-account-panel-tile]")) {
      const key = tile.getAttribute("data-account-panel-tile");
      expect(tile.querySelector(`[data-tile-hint-for="${key}"]`), key ?? "").not.toBeNull();
    }
  });
});

describe("closing it", () => {
  it("closes on Escape, keeps that Escape from the page's own listeners, and gives focus back to the card", async () => {
    const { card } = renderCard();
    const panel = await openPanel(card);
    const page = vi.fn();
    document.addEventListener("keydown", page);
    fireEvent.keyDown(panel, { key: "Escape" });
    document.removeEventListener("keydown", page);
    expect(page).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(card));
    expect(card).toHaveAttribute("aria-expanded", "false");
  });

  it("closes on a press outside it", async () => {
    const { card } = renderCard();
    await openPanel(card);
    await nextTask();
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes from its own close button, focus back on the card", async () => {
    const { card } = renderCard();
    const panel = await openPanel(card);
    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(card));
  });

  it("closes on a pick, opening it through the sidebar's navigation, focus back on the card", async () => {
    for (const [name, to] of [
      ["Accounts & Pools", "/admin/accounts"],
      [/^Runtime/, "/admin/gateway"],
      [/^Admin overview/, "/admin"],
      ["Open your contact card", CARD_PATH],
    ] as const) {
      const { card, navigate } = renderCard();
      const panel = await openPanel(card);
      fireEvent.click(within(panel).getByRole("link", { name }));
      expect(navigate).toHaveBeenCalledWith(to);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(card));
      cleanup();
    }
  });

  it("leaves a modified click to the browser and stays open", async () => {
    const { card, navigate } = renderCard();
    const panel = await openPanel(card);
    // jsdom cannot open a tab: the browser's own action is stopped after the panel has had its say.
    const stopNavigation = (event: Event) => event.preventDefault();
    window.addEventListener("click", stopNavigation);
    fireEvent.click(within(panel).getByRole("link", { name: "Usage" }), { ctrlKey: true });
    window.removeEventListener("click", stopNavigation);
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("opens Help in its window, closes, and closes the drawer after", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { card, onNavigate } = renderCard();
    const panel = await openPanel(card);
    fireEvent.click(within(panel).getByRole("button", { name: "Help" }));
    expect(open).toHaveBeenCalledWith("https://help.example.test/", "_blank", expect.stringContaining("noopener"));
    expect(onNavigate).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the panel open while the theme changes, so the change is seen", async () => {
    const { card } = renderCard();
    const panel = await openPanel(card);
    fireEvent.click(within(panel).getByRole("radio", { name: "Dark" }));
    expect(state.setTheme).toHaveBeenCalledWith("dark");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("Log out", () => {
  it("closes the panel and signs out: the config cleared, the device tokens dropped, the runtime disconnected", async () => {
    const { card, onNavigate } = renderCard();
    const panel = await openPanel(card);
    fireEvent.click(within(panel).getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(state.saveConfig).toHaveBeenCalledWith({ ...defaultConfig }));
    expect(state.clearAllDeviceTokens).toHaveBeenCalled();
    expect(state.disconnect).toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("on a phone", () => {
  it("keeps the clock's room once and ends at the screen's foot, both by the sheet's own rule", async () => {
    const { card } = renderCard({ drawer: true });
    const panel = await openPanel(card);
    expect(panel).toHaveClass("top-safe-top", "bottom-0", "pt-4");
    // A top or a height of its own would put its foot below the screen, and Log out with it.
    expect(panel.className).not.toMatch(/(^|\s)(top-0|h-\S+)/);
    expect(panel.className).not.toContain("--safe-top");
  });

  it("is a sheet from the side, with 44px targets", async () => {
    const { card } = renderCard({ drawer: true });
    const panel = await openPanel(card);
    expect(panel).toHaveAttribute("data-presentation", "phone");
    expect(panel.className).toContain("left-0");
    expect(panel.className).toContain("slide-in-from-left");
    expect(within(panel).getByRole("link", { name: "Open your contact card" }).className).toContain("min-h-11");
    for (const row of panel.querySelectorAll("[data-account-panel-row]")) expect(row.className).toContain("min-h-11");
    for (const button of [within(panel).getByRole("button", { name: "Help" }), within(panel).getByRole("button", { name: "Log out" })]) {
      expect(button.className).toContain("min-h-11");
    }
    // The close is a 32px round that reaches 44px under a finger, and each theme segment reaches 44px.
    expect(within(panel).getByRole("button", { name: "Close" }).querySelector("[data-shell-touch-reach]")).not.toBeNull();
    expect(within(panel).getByRole("radio", { name: "Light" }).className).toContain("after:-inset-y-2");
    for (const tile of panel.querySelectorAll("[data-account-panel-tile]")) expect(tile.className).toContain("min-h-[96px]");
  });
});
