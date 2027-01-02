/** @vitest-environment jsdom */

/**
 * Step 6: the phone's Menu (68px two-zone ribbon with names, logo, project entry, Settings cog, Trash, account icon,
 * inline Projects list, and full-height Settings / Account sheets over the Menu) and Compact Sidebar (18px cog beside
 * his card and 18px Trash, opening the same two panels covering the sidebar on desktop and as sheets on a phone).
 */

import { globSync, readFileSync } from "node:fs";
import { useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAppRailOrderForTests } from "@/components/app-rail/useAppRailOrder";
import { MAIN_NAV, type NavNode } from "@/components/nav/nav-tree";
import { ShellListProvider } from "@/components/shell/shell-list";
import Sidebar from "@/components/sidebar/Sidebar";
import { SidebarToggle } from "@/components/sidebar/SidebarToggle";
import { SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import type { GatewayClient } from "@/gateway/client";
import { defaultConfig } from "@/gateway/settings";
import { GatewayContext } from "@/gateway/store";
import { BACK_LAYER_STATE_KEY } from "@/lib/back-closes";
import { showSidebarLayout } from "@/lib/sidebar-layout";
import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";
import PhoneMenu from "@/mobile/PhoneMenu";

const onLayerEntry = () => (window.history.state as Record<string, unknown> | null)?.[BACK_LAYER_STATE_KEY] === true;

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;

  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
    this.isPrimary = props.isPrimary ?? true;
  }
}

const state = vi.hoisted(() => {
  const mk = (id: string, name: string) => ({
    id,
    name,
    description: null,
    avatar: { kind: "initials" as const },
    createdAt: "2026-07-11T00:00:00.000Z",
    updatedAt: "2026-07-11T00:00:00.000Z",
    counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
  });
  const harbour = mk("harbour", "Harbour Works");
  const orchard = mk("orchard", "Orchard");
  const kiln = mk("kiln", "Kiln");
  return {
    mk,
    harbour,
    orchard,
    kiln,
    isMobile: true,
    adminTreeEmpty: false,
    project: {} as Record<string, unknown>,
    activeFlowRuns: 2,
    trashCount: 4,
    signInMode: "platform" as "password" | "platform" | null,
    theme: "light" as string | undefined,
    setTheme: vi.fn(),
    saveConfig: vi.fn(),
    clearAllDeviceTokens: vi.fn(),
    disconnect: vi.fn(),
    resetProject(over: Record<string, unknown> = {}) {
      this.project = {
        enabled: true,
        projects: [harbour, orchard, kiln],
        loading: false,
        ready: true,
        allProjects: false,
        lastProjectId: harbour.id,
        selectedProject: harbour,
        selectedProjectId: harbour.id,
        scopeProjectId: harbour.id,
        pinnedProjectIds: new Set<string>([orchard.id]),
        canPinProjects: true,
        setProjectPinned: vi.fn(async () => undefined),
        setSelectedProjectId: vi.fn(),
        setAllProjects: vi.fn(),
        ...over,
      };
    },
  };
});

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.isMobile }));
vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({
    settings: { siteName: "Acme", siteDescription: "", helpUrl: "https://help.example.test/" },
    ready: true,
    siteIconUrl: undefined,
    siteLogoUrl: undefined,
    update: vi.fn(),
  }),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: vi.fn(), clearSession: vi.fn(), setSelectedAgentId: vi.fn(), selectedAgentId: "main" }),
  useOptionalSession: () => null,
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: [] }, loading: false }),
  useAgentList: () => [],
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgentsState: (agents: unknown[]) => ({ agents, ready: true }),
}));
vi.mock("@/hooks/useChatTrashCount", () => ({ useChatTrashCount: () => state.trashCount }));
vi.mock("@/hooks/useChatsNeedingYou", () => ({ useChatsNeedingYou: () => new Set<string>() }));
vi.mock("@/hooks/useFlowRuns", () => ({ useActiveFlowRunCount: () => state.activeFlowRuns }));
vi.mock("@/contexts/DevModeContext", () => ({ useDevMode: () => ({ devMode: false }) }));
vi.mock("@/contexts/DevelopmentModeContext", () => ({
  DEVELOPMENT_ENABLED: false,
  useDevelopmentMode: () => ({ developmentMode: false }),
}));
vi.mock("@/hooks/usePromptCaptureEnabled", () => ({ usePromptCaptureEnabled: () => ({ enabled: false }) }));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({
    displayName: "Claire Bennett",
    description: "Studio lead",
    initials: "CB",
    cardPath: "/manage/contacts?list=list_main&contact=op-card",
  }),
}));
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
vi.mock("@/components/nav/use-admin-nav-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/nav/use-admin-nav-tree")>();
  return {
    ...actual,
    useAdminNavTree: () => (state.adminTreeEmpty ? [] : actual.useAdminNavTree()),
  };
});
vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  isDirectMode: () => true,
  saveConfig: state.saveConfig,
}));
vi.mock("@/gateway/device-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/device-identity")>()),
  clearAllDeviceTokens: state.clearAllDeviceTokens, // secret-scan-ok: mocked function, not a token
}));
vi.mock("@/components/sidebar/recent-chats/SidebarRecentChats", () => ({
  SidebarRecentChats: ({ topContent }: { topContent?: ReactNode }) => (
    <div data-testid="chat-list" data-sidebar-chat-list>
      <label data-sidebar-chat-search>
        <input aria-label="Search chats" placeholder="Search" defaultValue="" />
      </label>
      {topContent}
    </div>
  ),
}));

function makeGateway(savedEntries: Array<{ kind: string; ref: string; zone?: "top" | "bottom" }> = []) {
  return {
    status: "connected",
    error: null,
    features: { methods: ["apps.rail.get", "apps.rail.update"], events: [] },
    onStatus: () => () => {},
    on: () => () => {},
    disconnect: state.disconnect,
    request: vi.fn(async (method: string) =>
      method === "apps.rail.get" ? { ok: true, payload: { entries: savedEntries } } : { ok: false },
    ),
  } as unknown as GatewayClient;
}

function PathProbe() {
  const loc = useLocation();
  return <output data-testid="loc">{`${loc.pathname}${loc.search}`}</output>;
}

function PhoneHarness({
  initialPath = "/",
  savedEntries = [],
}: {
  initialPath?: string;
  savedEntries?: Array<{ kind: string; ref: string; zone?: "top" | "bottom" }>;
}) {
  const [open, setOpen] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <GatewayContext.Provider value={makeGateway(savedEntries)}>
      <MemoryRouter initialEntries={[initialPath]}>
        <SidebarCollapseProvider>
          <ShellListProvider>
            <SidebarToggle ref={triggerRef} drawer={{ open, onOpen: () => setOpen(true) }} />
            <PhoneMenu open={open} onOpenChange={setOpen} triggerRef={triggerRef} />
            <PathProbe />
          </ShellListProvider>
        </SidebarCollapseProvider>
      </MemoryRouter>
    </GatewayContext.Provider>
  );
}

function CompactDesktopHarness({ initialPath = "/" }: { initialPath?: string }) {
  function Controls() {
    const { setHidden, setPeeking, requestHide, setPreviewActive } = useSidebarCollapse();
    return (
      <div data-testid="compact-controls">
        <button type="button" onClick={() => setHidden(true)}>hide</button>
        <button type="button" onClick={() => setPeeking(true)}>peek</button>
        <button
          type="button"
          onClick={() => {
            requestHide();
            setPreviewActive(true);
            setPeeking(true);
          }}
        >
          tabs-peek
        </button>
      </div>
    );
  }
  return (
    <GatewayContext.Provider value={makeGateway()}>
      <MemoryRouter initialEntries={[initialPath]}>
        <SidebarCollapseProvider>
          <ShellListProvider>
            <Sidebar />
            <Controls />
            <PathProbe />
          </ShellListProvider>
        </SidebarCollapseProvider>
      </MemoryRouter>
    </GatewayContext.Provider>
  );
}

function pressButton(el: HTMLElement, pointerType: "mouse" | "touch" = "mouse") {
  expect(el.closest("[inert]")).toBeNull();
  fireEvent(el, new TestPointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType }));
  fireEvent(el, new TestPointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType }));
  fireEvent.click(el, { button: 0 });
}

function swipeLeft(target: HTMLElement) {
  const init = { bubbles: true, cancelable: true, button: 0, pointerId: 7, pointerType: "touch", isPrimary: true };
  fireEvent(target, new TestPointerEvent("pointerdown", { ...init, clientX: 260, clientY: 200 }));
  fireEvent(target, new TestPointerEvent("pointermove", { ...init, clientX: 220, clientY: 201 }));
  fireEvent(target, new TestPointerEvent("pointermove", { ...init, clientX: 160, clientY: 202 }));
  fireEvent(target, new TestPointerEvent("pointerup", { ...init, clientX: 160, clientY: 202 }));
}

beforeEach(() => {
  localStorage.clear();
  writeSidebarProjectScope("project");
  showSidebarLayout("ribbon");
  resetAppRailOrderForTests();
  state.isMobile = true;
  state.adminTreeEmpty = false;
  state.activeFlowRuns = 2;
  state.trashCount = 4;
  state.signInMode = "platform";
  state.theme = "light";
  state.resetProject();
  state.setTheme.mockReset();
  state.saveConfig.mockReset();
  state.clearAllDeviceTokens.mockReset();
  state.disconnect.mockReset();
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => true);
  for (const name of ["ResizeObserver", "IntersectionObserver", "MutationObserver"]) {
    if (typeof globalThis[name as keyof typeof globalThis] !== "undefined") continue;
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    );
  }
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(async () => {
  cleanup();
  showSidebarLayout("ribbon");
  vi.restoreAllMocks();
  // A sheet that closed by unmounting gives its history entry back asynchronously.
  await waitFor(() => expect(onLayerEntry()).toBe(false));
});

describe("phone Menu ribbon, list and Projects", () => {
  it("draws the 68px ribbon in both zones with names, logo, project entry, Settings, Trash and first name, and starts the list with Search", async () => {
    render(
      <PhoneHarness
        savedEntries={[
          { kind: "builtin", ref: "inbox", zone: "top" },
          { kind: "builtin", ref: "chats", zone: "top" },
          { kind: "project", ref: "orchard", zone: "top" },
          { kind: "builtin", ref: "dashboard", zone: "bottom" },
        ]}
      />,
    );
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });
    const rail = menu.querySelector<HTMLElement>('[data-app-rail="drawer"]')!;
    await waitFor(() => expect(rail.querySelector('[data-app-rail-entry="project:orchard"]')).not.toBeNull());
    expect(rail).toHaveStyle({ width: "68px" });
    expect(rail).toHaveClass("border-r", "pl-px", "pt-2.5");
    expect(rail.querySelector("[data-app-rail-logo]")).not.toBeNull();
    expect(rail.querySelector('[data-app-rail-project] [data-app-rail-name]')).toHaveTextContent("Harbour Works");

    const topNames = [...rail.querySelectorAll('[data-app-rail-zone="top"] [data-app-rail-name]')].map((el) => el.textContent);
    const bottomNames = [...rail.querySelectorAll('[data-app-rail-zone="bottom"] [data-app-rail-name]')].map((el) => el.textContent);
    expect(topNames).toEqual(["Inbox", "Chats", "Orchard", "Add"]);
    expect(bottomNames).toEqual(["Dashboard", "Settings", "Trash"]);
    expect(rail.querySelector('[data-app-rail-card] [data-app-rail-name]')).toHaveTextContent("Claire");
    expect(within(rail).queryByRole("button", { name: "Manage" })).toBeNull();

    // Dashboard stays on one line with truncate and comfortable 2px horizontal inset inside 64px tile.
    const dashName = within(rail).getByRole("link", { name: "Dashboard" }).querySelector("[data-app-rail-name]")!;
    expect(dashName).toHaveClass("truncate", "px-0.5");

    // Chosen tile matches desktop (white tile via --rail-tile-chosen, no darker bg-sidebar-primary box).
    const chatsTile = within(rail).getByRole("link", { name: "Chats" });
    expect(chatsTile).toHaveAttribute("data-app-rail-chosen");
    expect(chatsTile).toHaveClass("[--entry-tile:var(--rail-tile-chosen)]");
    expect(chatsTile).not.toHaveClass("bg-sidebar-primary");

    // List beside the ribbon has no project selector above it, clears the Menu close button, and starts with Search.
    const aside = menu.querySelector<HTMLElement>("aside[data-mobile-sidebar-drawer]")!;
    expect(aside.querySelector("[data-sidebar-title-row]")).toBeNull();
    expect(aside.querySelector("[data-sidebar-below-project]")).toHaveClass("pt-12");
    expect(within(aside).getByLabelText("Search chats")).toBeInTheDocument();
    expect(within(menu).getByRole("button", { name: "Close navigation menu" })).toBeInTheDocument();
  });

  it("opens Dashboard directly and lights Dashboard on /dashboard (DASHBOARD_LIGHTS_PROJECT)", async () => {
    const view = render(<PhoneHarness initialPath="/dashboard" />);
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });
    const rail = menu.querySelector<HTMLElement>('[data-app-rail="drawer"]')!;
    const lit = [...rail.querySelectorAll("[data-app-rail-chosen]")].map((el) => el.getAttribute("aria-label"));
    expect(lit).toEqual(["Dashboard"]);

    view.unmount();
    await waitFor(() => expect(onLayerEntry()).toBe(false));
    render(<PhoneHarness initialPath="/" />);
    const openMenu = await screen.findByRole("dialog", { name: "Navigation menu" });
    pressButton(within(openMenu).getByRole("link", { name: "Dashboard" }), "touch");
    expect(screen.getByTestId("loc")).toHaveTextContent("/dashboard");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation menu" })).toBeNull());
  });

  it("opens Projects in the list's place from the project entry, switches project with the Menu still open, and handles Escape and pinned projects", async () => {
    render(
      <PhoneHarness
        savedEntries={[
          { kind: "builtin", ref: "inbox", zone: "top" },
          { kind: "builtin", ref: "chats", zone: "top" },
          { kind: "project", ref: "orchard", zone: "top" },
          { kind: "builtin", ref: "dashboard", zone: "bottom" },
        ]}
      />,
    );
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });
    const rail = menu.querySelector<HTMLElement>('[data-app-rail="drawer"]')!;
    await waitFor(() => expect(rail.querySelector('[data-app-rail-entry="project:orchard"]')).not.toBeNull());
    const chatList = screen.getByTestId("chat-list");
    const projectBtn = within(rail).getByRole("button", { name: "Harbour Works" });

    pressButton(projectBtn, "touch");
    const projectsPanel = menu.querySelector<HTMLElement>("[data-drawer-projects-panel]")!;
    expect(projectsPanel).not.toBeNull();
    expect(menu.querySelector("[data-sidebar-below-project]")).toHaveClass("hidden");
    expect(projectBtn).toHaveAttribute("aria-expanded", "true");
    expect(projectBtn).toHaveAttribute("data-app-rail-chosen");

    // Picking a project closes Projects, selects it, and keeps the Menu open with the same mounted chat list.
    fireEvent.click(within(projectsPanel).getByRole("option", { name: /Orchard/ }));
    expect(state.project.setSelectedProjectId).toHaveBeenCalledWith("orchard");
    expect(menu.querySelector("[data-drawer-projects-panel]")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    expect(screen.getByTestId("chat-list")).toBe(chatList);
    expect(document.activeElement).toBe(projectBtn);

    // Escape closes Projects first without closing the Menu.
    pressButton(projectBtn, "touch");
    const reopened = menu.querySelector<HTMLElement>("[data-drawer-projects-panel]")!;
    fireEvent.keyDown(within(reopened).getByRole("option", { name: /All projects/ }), { key: "Escape" });
    expect(menu.querySelector("[data-drawer-projects-panel]")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    expect(document.activeElement).toBe(projectBtn);

    // Pressing a pinned project on the ribbon while Projects is open closes Projects and keeps the Menu open.
    pressButton(projectBtn, "touch");
    expect(menu.querySelector("[data-drawer-projects-panel]")).not.toBeNull();
    pressButton(within(rail).getByRole("button", { name: "Orchard" }), "touch");
    expect(menu.querySelector("[data-drawer-projects-panel]")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();

    // Phone Back with Projects open closes Projects first (returning focus to the project entry), and a second Back closes the Menu.
    pressButton(projectBtn, "touch");
    expect(menu.querySelector("[data-drawer-projects-panel]")).not.toBeNull();
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(menu.querySelector("[data-drawer-projects-panel]")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    expect(document.activeElement).toBe(projectBtn);

    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation menu" })).toBeNull());
  });

  it("focuses the list rather than the search field when opening >20 projects on a phone so the keyboard stays down", async () => {
    const many = [state.harbour, ...Array.from({ length: 24 }, (_, idx) => state.mk(`p-${idx + 1}`, `Project ${idx + 1}`))];
    state.resetProject({ projects: many });
    render(<PhoneHarness />);
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });
    const rail = menu.querySelector<HTMLElement>('[data-app-rail="drawer"]')!;
    pressButton(within(rail).getByRole("button", { name: "Harbour Works" }), "touch");
    const projectsPanel = menu.querySelector<HTMLElement>("[data-drawer-projects-panel]")!;
    const searchInput = within(projectsPanel).getByPlaceholderText("Search projects...");
    expect(document.activeElement).not.toBe(searchInput);
    expect(projectsPanel.contains(document.activeElement)).toBe(true);
  });
});

describe("phone Menu Settings and Account sheets", () => {
  it.each([
    ["Settings", "Settings", "settings"],
    ["Claire, account", "Your account", "account"],
  ] as const)("fills the screen width and closes only the %s sheet on Close button, Escape, swipe left and Back, returning focus to its icon", async (triggerName, dialogName, panelId) => {
    render(<PhoneHarness />);
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });
    const trigger = within(menu).getByRole("button", { name: triggerName });

    // 1. Full width with no cap, and Close button
    pressButton(trigger, "touch");
    const sheet1 = await screen.findByRole("dialog", { name: dialogName });
    expect(sheet1).toHaveAttribute("data-phone-panel-sheet", panelId);
    expect(sheet1).toHaveClass("w-full", "max-w-none", "sm:max-w-none", "pt-safe-top", "pl-safe-left", "bg-sidebar");
    expect(sheet1.querySelector("[data-sheet-foot]")).toHaveClass("h-safe-bottom");
    pressButton(within(sheet1).getByRole("button", { name: "Close" }), "touch");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // 2. Escape closes only the top sheet
    pressButton(trigger, "touch");
    const sheet2 = await screen.findByRole("dialog", { name: dialogName });
    fireEvent.keyDown(sheet2, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // 3. Swipe left closes only the top sheet
    pressButton(trigger, "touch");
    const sheet3 = await screen.findByRole("dialog", { name: dialogName });
    swipeLeft(sheet3);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // 4. Phone Back closes only the top sheet; a second Back closes the Menu.
    pressButton(trigger, "touch");
    await screen.findByRole("dialog", { name: dialogName });
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation menu" })).toBeNull());
  });

  it("scrolls Settings as one (Admin included) with 44px rows and no row gap, closes both sheet and Menu on pick, and leaves every Dashboard, Manage and account page reachable on the phone", async () => {
    render(<PhoneHarness />);
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });

    // Open Settings sheet and inspect structure + rows.
    pressButton(within(menu).getByRole("button", { name: "Settings" }), "touch");
    const settingsSheet = await screen.findByRole("dialog", { name: "Settings" });
    const scroller = settingsSheet.querySelector<HTMLElement>("[data-sidebar-panel-scroller]")!;
    const adminBlock = settingsSheet.querySelector<HTMLElement>("[data-settings-panel-admin]")!;
    expect(scroller.contains(adminBlock)).toBe(true);
    for (const list of settingsSheet.querySelectorAll<HTMLElement>('ul[role="list"]')) {
      expect(list).not.toHaveClass("gap-px");
      expect(list).not.toHaveClass("gap-1");
    }
    const settingsRows = [...settingsSheet.querySelectorAll<HTMLAnchorElement>("[data-sidebar-panel-row]")];
    expect(settingsRows.length).toBeGreaterThan(0);
    for (const row of settingsRows) expect(row).toHaveClass("min-h-11");
    const reachableKeys = new Set(settingsRows.map((row) => row.getAttribute("data-sidebar-panel-row")));
    fireEvent.keyDown(settingsSheet, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    // Open Account sheet and collect its rows + contact card.
    pressButton(within(menu).getByRole("button", { name: "Claire, account" }), "touch");
    const accountSheet = await screen.findByRole("dialog", { name: "Your account" });
    expect(within(accountSheet).getByRole("link", { name: "Open your contact card" })).toHaveClass("min-h-11");
    for (const list of accountSheet.querySelectorAll<HTMLElement>('ul[role="list"]')) {
      expect(list).not.toHaveClass("gap-px");
      expect(list).not.toHaveClass("gap-1");
    }
    const footLinks = within(accountSheet).getByRole("button", { name: "Help" }).parentElement!;
    expect(footLinks).not.toHaveClass("gap-px");
    expect(footLinks).not.toHaveClass("gap-1");
    for (const row of accountSheet.querySelectorAll<HTMLAnchorElement>("[data-sidebar-panel-row]")) {
      expect(row).toHaveClass("min-h-11");
      reachableKeys.add(row.getAttribute("data-sidebar-panel-row"));
    }

    // One list covering every page that stood under Dashboard, Manage and the old account panel.
    const childrenOf = (key: string) => (MAIN_NAV.find((n) => n.key === key)?.children ?? []).map((c: NavNode) => c.key);
    const requiredOnPhone = [
      ...childrenOf("dashboard"),
      ...childrenOf("manage"),
      "admin-providers",
      "admin-routing",
      "admin-usage",
      "admin-agent-connections",
      "admin-vault",
      "admin-resources",
      "admin-overview", // Runtime ("admin-maintenance") is reached through Administration (/admin).
    ];
    for (const key of requiredOnPhone) {
      expect(reachableKeys.has(key), `missing ${key} on phone`).toBe(true);
    }

    // Picking a page opens it and closes both sheet and Menu.
    fireEvent.click(within(accountSheet).getByRole("link", { name: "Resources" }));
    expect(screen.getByTestId("loc")).toHaveTextContent("/admin/resources");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("omits Admin lines in both phone sheets when Admin's tree is empty", async () => {
    state.adminTreeEmpty = true;
    render(<PhoneHarness />);
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });

    pressButton(within(menu).getByRole("button", { name: "Settings" }), "touch");
    const settingsSheet = await screen.findByRole("dialog", { name: "Settings" });
    expect(settingsSheet.querySelector("[data-settings-panel-admin]")).toBeNull();
    expect(within(settingsSheet).queryByRole("link", { name: "Administration" })).toBeNull();
    fireEvent.keyDown(settingsSheet, { key: "Escape" });

    pressButton(within(menu).getByRole("button", { name: "Claire, account" }), "touch");
    const accountSheet = await screen.findByRole("dialog", { name: "Your account" });
    expect(accountSheet.querySelectorAll("[data-sidebar-panel-row]")).toHaveLength(0);
    expect(within(accountSheet).getByRole("link", { name: "Open your contact card" })).toBeInTheDocument();
  });
});

describe("Compact Sidebar cog, panels and states", () => {
  beforeEach(() => {
    state.isMobile = false;
    showSidebarLayout("compact");
  });

  it("places an 18px Settings cog between his card and 18px Trash, keeps its selector and menu unchanged, and opens both panels covering the sidebar from left 0 with focus returning after inert clears", async () => {
    render(<CompactDesktopHarness />);
    const aside = document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
    expect(document.querySelector("[data-app-rail]")).toBeNull();
    expect(aside.querySelector("[data-sidebar-title-row]")).not.toBeNull();

    // Menu keeps Dashboard (link carrying the active flow runs badge) and Manage pages unchanged.
    const nav = aside.querySelector<HTMLElement>("[data-sidebar-nav]")!;
    const dashboardLink = within(nav).getByRole("link", { name: /^Dashboard/ });
    expect(dashboardLink).toHaveAttribute("href", "/dashboard");
    expect(dashboardLink).toHaveTextContent(/Dashboard\s*2/);
    fireEvent.click(within(nav).getByRole("button", { name: "Manage" }));
    expect(within(nav).getByRole("link", { name: "Agents" })).toBeInTheDocument();

    // Foot: card -> 18px Settings cog -> 18px Trash.
    const userRow = aside.querySelector<HTMLElement>("[data-sidebar-user-row]")!;
    const card = within(userRow).getByRole("button", { name: /Claire Bennett/ });
    const cog = within(userRow).getByRole("button", { name: "Settings" });
    const trash = within(userRow).getByRole("button", { name: "Trash, 4 chats" });
    expect(card.compareDocumentPosition(cog)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(cog.compareDocumentPosition(trash)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(cog.querySelector("svg")).toHaveClass("h-[18px]", "w-[18px]");
    expect(trash.querySelector("svg")).toHaveClass("h-[18px]", "w-[18px]");

    // Cog opens Settings covering Compact Sidebar from left 0, hides the toggle, and returns focus to cog on Escape.
    pressButton(cog);
    const settingsPanel = await screen.findByRole("dialog", { name: "Settings" });
    expect(settingsPanel).toHaveAttribute("data-sidebar-panel", "settings");
    expect(settingsPanel).toHaveAttribute("data-sidebar-panel-mode", "cover");
    expect(settingsPanel.style.left).toBe("0px");
    expect(document.querySelector("[data-sidebar-toggle]")).toBeNull();
    expect(aside).toHaveAttribute("inert");
    fireEvent.keyDown(settingsPanel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(aside).not.toHaveAttribute("inert");
    expect(document.activeElement).toBe(cog);

    // Card opens his own panel covering Compact Sidebar from left 0, and returns focus to card on Close.
    pressButton(card);
    const accountPanel = await screen.findByRole("dialog", { name: "Your account" });
    expect(accountPanel).toHaveAttribute("data-sidebar-panel", "account");
    expect(accountPanel.style.left).toBe("0px");
    fireEvent.click(within(accountPanel).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(aside).not.toHaveAttribute("inert");
    expect(document.activeElement).toBe(card);
  });

  it("pins a hidden floating Compact Sidebar when the cog is pressed, leaving Settings open over the pinned sidebar", async () => {
    render(<CompactDesktopHarness />);
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    fireEvent.click(screen.getByRole("button", { name: "peek" }));
    const aside = document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
    expect(aside).toHaveAttribute("data-sidebar-state", "peek");
    expect(aside).not.toHaveAttribute("inert");

    const cog = within(aside).getByRole("button", { name: "Settings" });
    pressButton(cog, "mouse");

    const panel = await screen.findByRole("dialog", { name: "Settings" });
    expect(panel).toHaveAttribute("data-sidebar-panel", "settings");
    expect(panel).toHaveAttribute("data-sidebar-panel-mode", "cover");
    expect(panel.style.left).toBe("0px");
    expect(aside).toHaveAttribute("data-sidebar-state", "pinned");

    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(aside).toHaveAttribute("data-sidebar-state", "pinned");
    expect(document.activeElement).toBe(cog);
  });

  it("floats Settings at left 0 when Compact Sidebar is in float-only tabs mode", async () => {
    render(<CompactDesktopHarness />);
    fireEvent.click(screen.getByRole("button", { name: "tabs-peek" }));
    const aside = document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
    expect(aside).toHaveAttribute("data-sidebar-state", "peek");

    pressButton(within(aside).getByRole("button", { name: "Settings" }), "mouse");
    const panel = await screen.findByRole("dialog", { name: "Settings" });
    expect(panel).toHaveAttribute("data-sidebar-panel", "settings");
    expect(panel).toHaveAttribute("data-sidebar-panel-mode", "float");
    expect(panel.style.left).toBe("0px");
  });

  it("opens the same two sheets over the phone Menu in Compact Sidebar", async () => {
    state.isMobile = true;
    render(<PhoneHarness />);
    const menu = await screen.findByRole("dialog", { name: "Navigation menu" });
    expect(menu.querySelector("[data-app-rail]")).toBeNull();

    const cog = within(menu).getByRole("button", { name: "Settings" });
    pressButton(cog, "touch");
    const settingsSheet = await screen.findByRole("dialog", { name: "Settings" });
    expect(settingsSheet).toHaveAttribute("data-phone-panel-sheet", "settings");
    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(cog));

    const card = within(menu).getByRole("button", { name: /Claire Bennett/ });
    pressButton(card, "touch");
    const accountSheet = await screen.findByRole("dialog", { name: "Your account" });
    expect(accountSheet).toHaveAttribute("data-phone-panel-sheet", "account");
    fireEvent.click(within(accountSheet).getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(state.saveConfig).toHaveBeenCalledWith({ ...defaultConfig }));
    expect(state.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe("one Log out in the sidebar and phone menu", () => {
  it("keeps logoutOperatorSession and the Log out button in one place each", () => {
    const files = globSync("src/components/sidebar/**/*.{ts,tsx}", { cwd: process.cwd() })
      .concat(globSync("src/mobile/**/*.{ts,tsx}", { cwd: process.cwd() }))
      .map((file) => file.split("\\").join("/"))
      .filter((file) => !/\.test\.tsx?$/.test(file));
    const logoutDefs = files.filter((file) => /export\s+async\s+function\s+logoutOperatorSession\b/.test(readFileSync(file, "utf8")));
    const logoutButtons = files.filter((file) => /data-account-panel-logout/.test(readFileSync(file, "utf8")));
    expect(logoutDefs).toEqual(["src/components/sidebar/account-panel/logout-session.ts"]);
    expect(logoutButtons).toEqual(["src/components/sidebar/account-panel/AccountPanelFoot.tsx"]);
  });
});
