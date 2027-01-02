/** @vitest-environment jsdom */

/**
 * His own panel (`SidebarAccountPanel` + `AccountIdentity` + `AccountPanelFoot` + `logoutOperatorSession`), shared
 * between the desktop `SidebarPanelHolder` and the phone `PhonePanelSheet`: contact card link, five personal/system
 * Admin rows with live hints, Theme, Player One account (platform sign-in only), Help, and the one Log out path.
 */

import { useRef, useState } from "react";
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
vi.mock("@/pages/admin/hub/tile-hints", () => ({
  TileHintFor: ({ pageKey, singleLine }: { pageKey: string; singleLine?: boolean }) => (
    <span data-tile-hint-for={pageKey} data-single-line={singleLine ? "true" : undefined} />
  ),
}));
vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  isDirectMode: () => true,
  saveConfig: state.saveConfig,
}));
vi.mock("@/gateway/device-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/device-identity")>()),
  clearAllDeviceTokens: state.clearAllDeviceTokens, // secret-scan-ok: mocked function, not a token
}));

import { SidebarPanelHolder, type SidebarPanel } from "@/components/sidebar/SidebarPanelHolder";
import { SidebarAccountPanel } from "@/components/sidebar/SidebarRibbonPanels";
import { AccountIdentity } from "@/components/sidebar/account-panel/AccountPanelHead";
import { ACCOUNT_OWN_PANEL_KEYS, pickNavNodesByKey } from "@/components/sidebar/account-panel/account-panel-pages";
import { logoutOperatorSession } from "@/components/sidebar/account-panel/logout-session";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { defaultConfig } from "@/gateway/settings";
import { PhonePanelSheet } from "@/mobile/PhonePanelSheet";

const CARD_PATH = "/manage/contacts?list=list_main&contact=op-card";

function AccountHarness({
  phone = false,
  navigate = vi.fn(),
  onNavigate = vi.fn(),
}: {
  phone?: boolean;
  navigate?: ReturnType<typeof vi.fn>;
  onNavigate?: ReturnType<typeof vi.fn>;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const panel: SidebarPanel | null = open
    ? {
        id: "account",
        title: "Your account",
        header: (
          <AccountIdentity userAvatar={<span>AE</span>} operatorName="Ada Example" operatorDescription="Head of AI" />
        ),
        onClose: close,
        triggerRef,
        content: (
          <SidebarAccountPanel
            operatorCardPath={CARD_PATH}
            onPick={(to) => {
              close();
              navigate(to);
            }}
            onClose={() => {
              close();
              if (!phone) triggerRef.current?.focus({ preventScroll: true });
            }}
            onHelp={onNavigate}
            onLogout={() => logoutOperatorSession({ disconnect: state.disconnect } as never, onNavigate)}
            phone={phone}
          />
        ),
      }
    : null;

  return (
    <MemoryRouter>
      <button ref={triggerRef} type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
        Ada Example
      </button>
      {phone ? (
        <PhonePanelSheet panel={panel} />
      ) : panel ? (
        <SidebarPanelHolder panel={panel} railWidth={64} width={320} mode="cover" elevated={false} />
      ) : null}
    </MemoryRouter>
  );
}

function renderPanel(options: { phone?: boolean; navigate?: ReturnType<typeof vi.fn>; onNavigate?: ReturnType<typeof vi.fn> } = {}) {
  const navigate = options.navigate ?? vi.fn();
  const onNavigate = options.onNavigate ?? vi.fn();
  render(<AccountHarness phone={options.phone} navigate={navigate} onNavigate={onNavigate} />);
  return { navigate, onNavigate, card: screen.getByRole("button", { name: "Ada Example" }) };
}

async function openPanel(card: HTMLElement) {
  fireEvent.click(card);
  return screen.findByRole("dialog", { name: "Your account" });
}

beforeEach(() => {
  state.signInMode = null;
  state.theme = "light";
  state.devMode = false;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  state.setTheme.mockReset();
  state.saveConfig.mockReset();
  state.clearAllDeviceTokens.mockReset();
  state.disconnect.mockReset();
});

describe("the pages his own panel offers", () => {
  it("picks Usage, Resources, Connections, Phone lines and Devices from ADMIN_NAV, omitting gated-off pages", () => {
    const pages = pickNavNodesByKey(ADMIN_NAV, ACCOUNT_OWN_PANEL_KEYS);
    expect(pages.map((page) => page.to)).toEqual([
      "/admin/usage",
      "/admin/resources",
      "/admin/connections",
      "/admin/phone-lines",
      "/admin/devices",
    ]);
    const tree = ADMIN_NAV.map((node) => ({ ...node, children: node.children?.filter((page) => page.key !== "admin-devices") }));
    expect(pickNavNodesByKey(tree, ACCOUNT_OWN_PANEL_KEYS).map((page) => page.key)).not.toContain("admin-devices");
  });
});

describe("contents and controls", () => {
  it("renders identity, contact card button, five Admin rows with single-line hints, Theme, Player One account, Help and muted Log out", async () => {
    state.signInMode = "platform";
    const { card } = renderPanel();
    const panel = await openPanel(card);
    const href = (name: RegExp | string) => within(panel).getByRole("link", { name }).getAttribute("href");
    expect(panel.querySelector("[data-account-panel-head]")).toHaveTextContent("Ada ExampleHead of AI");
    expect(href("Open your contact card")).toBe(CARD_PATH);
    expect(href("Usage")).toBe("/admin/usage");
    expect(href("Resources")).toBe("/admin/resources");
    expect(href("Connections")).toBe("/admin/connections");
    expect(href("Phone lines")).toBe("/admin/phone-lines");
    expect(href("Devices")).toBe("/admin/devices");
    expect(href(/^Player One account/)).toBe("https://dashboard.1p.dev");
    expect(within(panel).getByRole("button", { name: "Help" })).toBeInTheDocument();
    expect(within(panel).getByRole("group", { name: "Theme" })).toBeInTheDocument();
    for (const row of panel.querySelectorAll("[data-sidebar-panel-row]")) {
      const key = row.getAttribute("data-sidebar-panel-row");
      expect(row.querySelector(`[data-tile-hint-for="${key}"]`)).toHaveAttribute("data-single-line", "true");
    }
    const controls = within(panel).getAllByRole("button");
    const logOut = within(panel).getByRole("button", { name: "Log out" });
    expect(controls.at(-1)).toBe(logOut);
    expect(logOut.previousElementSibling?.tagName).toBe("HR");
    expect(logOut.className).toContain("text-muted-foreground");
    expect(logOut.className).not.toMatch(/destructive/);
  });

  it("keeps opaque bg-sidebar fills with no rounded-corner clip so Windows text stays sharp", async () => {
    for (const phone of [false, true]) {
      const { card } = renderPanel({ phone });
      const panel = await openPanel(card);
      expect(panel).toHaveClass("bg-sidebar");
      expect(panel.className).not.toMatch(/\brounded-/);
      expect(panel.querySelector("[data-sidebar-panel-scroller]")).toHaveClass("bg-sidebar");
      expect(panel.querySelector("[data-account-panel-foot]")).toHaveClass("bg-sidebar");
      cleanup();
    }
  });
});

describe("closing, navigation, theme and Log out", () => {
  it("closes on Escape and Close button with focus back on the trigger", async () => {
    const { card } = renderPanel();
    const panel = await openPanel(card);
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(card);

    const reopened = await openPanel(card);
    fireEvent.click(within(reopened).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(card);
  });

  it("opens picked links, leaves modified clicks to the browser, opens Help, and keeps panel open on Theme change", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { card, navigate, onNavigate } = renderPanel();
    const panel = await openPanel(card);

    const stopNavigation = (event: Event) => event.preventDefault();
    window.addEventListener("click", stopNavigation);
    fireEvent.click(within(panel).getByRole("link", { name: "Usage" }), { ctrlKey: true });
    window.removeEventListener("click", stopNavigation);
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("radio", { name: "Dark" }));
    expect(state.setTheme).toHaveBeenCalledWith("dark");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("link", { name: "Open your contact card" }));
    expect(navigate).toHaveBeenCalledWith(CARD_PATH);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const reopened = await openPanel(card);
    fireEvent.click(within(reopened).getByRole("button", { name: "Help" }));
    expect(open).toHaveBeenCalledWith("https://help.example.test/", "_blank", expect.stringContaining("noopener"));
    expect(onNavigate).toHaveBeenCalled();
  });

  it("signs out through the one logoutOperatorSession path", async () => {
    const { card, onNavigate } = renderPanel();
    const panel = await openPanel(card);
    fireEvent.click(within(panel).getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(state.saveConfig).toHaveBeenCalledWith({ ...defaultConfig }));
    expect(state.clearAllDeviceTokens).toHaveBeenCalled();
    expect(state.disconnect).toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("on a phone sheet", () => {
  it("clears safe areas and gives every row, button and theme chip a 44px touch target inside one scroller", async () => {
    const { card } = renderPanel({ phone: true });
    const sheet = await openPanel(card);
    expect(sheet).toHaveAttribute("data-phone-panel-sheet", "account");
    expect(sheet).toHaveClass("pt-safe-top", "pl-safe-left", "bg-sidebar");
    expect(within(sheet).getByRole("link", { name: "Open your contact card" }).className).toContain("min-h-11");
    for (const row of sheet.querySelectorAll("[data-sidebar-panel-row]")) {
      expect(row.className).toContain("min-h-11");
    }
    for (const button of [within(sheet).getByRole("button", { name: "Help" }), within(sheet).getByRole("button", { name: "Log out" })]) {
      expect(button.className).toContain("min-h-11");
    }
    expect(within(sheet).getByRole("button", { name: "Close" }).querySelector("[data-shell-touch-reach]")).not.toBeNull();
    expect(within(sheet).getByRole("radio", { name: "Light" }).className).toContain("after:-inset-y-2");
    const scroller = sheet.querySelector("[data-sidebar-panel-scroller]")!;
    expect(scroller.contains(sheet.querySelector("[data-account-panel-foot]")!)).toBe(true);
  });
});
