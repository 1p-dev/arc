/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LayoutDashboard } from "lucide-react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAppRailOrderForTests } from "@/components/app-rail/useAppRailOrder";
import { ADMIN_NAV, MAIN_NAV, type NavNode } from "@/components/nav/nav-tree";
import { ShellListProvider } from "@/components/shell/shell-list";
import Sidebar from "@/components/sidebar/Sidebar";
import {
  ACCOUNT_OWN_PANEL_KEYS,
  SETTINGS_ACTIVITY_KEYS,
  SETTINGS_ADMIN_KEYS,
  SETTINGS_AGENTS_DATA_KEYS,
} from "@/components/sidebar/account-panel/account-panel-pages";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import type { GatewayClient } from "@/gateway/client";
import { defaultConfig } from "@/gateway/settings";
import { GatewayContext } from "@/gateway/store";
import { showSidebarLayout } from "@/lib/sidebar-layout";
import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";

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
  const harbour = mk("harbour", "Harbour");
  const orchard = mk("orchard", "Orchard");
  return {
    harbour,
    orchard,
    project: {} as Record<string, unknown>,
    activeFlowRuns: 0,
    trashCount: 0,
    signInMode: null as "password" | "platform" | null,
    theme: "light" as string | undefined,
    setTheme: vi.fn(),
    saveConfig: vi.fn(),
    clearAllDeviceTokens: vi.fn(),
    disconnect: vi.fn(),
    hintMounts: [] as Array<{ pageKey: string; singleLine?: boolean }>,
    resetProject(over: Record<string, unknown> = {}) {
      this.project = {
        enabled: true,
        projects: [harbour, orchard],
        loading: false,
        ready: true,
        allProjects: false,
        lastProjectId: harbour.id,
        selectedProject: harbour,
        selectedProjectId: harbour.id,
        scopeProjectId: harbour.id,
        pinnedProjectIds: new Set<string>(),
        canPinProjects: true,
        setProjectPinned: vi.fn(async () => undefined),
        setSelectedProjectId: vi.fn(),
        setAllProjects: vi.fn(),
        ...over,
      };
    },
  };
});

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
vi.mock("@/pages/admin/hub/tile-hints", async () => {
  const { useEffect } = await import("react");
  return {
    TileHintFor: ({ pageKey, singleLine }: { pageKey: string; singleLine?: boolean }) => {
      useEffect(() => {
        state.hintMounts.push({ pageKey, singleLine });
      }, [pageKey, singleLine]);
      return <span data-tile-hint-for={pageKey} data-single-line={singleLine ? "true" : undefined} />;
    },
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
  SidebarRecentChats: ({ topContent, topRowEnd }: { topContent?: ReactNode; topRowEnd?: ReactNode }) => (
    <div data-testid="chat-list" data-sidebar-chat-list>
      {topRowEnd ? <div data-sidebar-search-row="">{topRowEnd}</div> : null}
      {topContent}
    </div>
  ),
}));

function makeGateway(
  savedEntries: Array<{ kind: string; ref: string }> = [],
  initialStatus: "connected" | "disconnected" = "connected",
) {
  let status = initialStatus;
  const listeners = new Set<() => void>();
  const client = {
    get status() {
      return status;
    },
    error: null,
    features: { methods: ["apps.rail.get", "apps.rail.update"], events: [] },
    onStatus: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    on: () => () => {},
    disconnect: state.disconnect,
    request: vi.fn(async (method: string) =>
      method === "apps.rail.get" ? { ok: true, payload: { entries: savedEntries } } : { ok: false },
    ),
    setStatus(next: "connected" | "disconnected") {
      status = next;
      for (const listener of listeners) listener();
    },
  };
  return client;
}

function PathProbe() {
  const loc = useLocation();
  return <output data-testid="loc">{`${loc.pathname}${loc.search}`}</output>;
}

function renderShell({
  path = "/",
  presentation = "desktop" as "desktop" | "drawer",
  savedEntries = [] as Array<{ kind: string; ref: string }>,
  gateway = makeGateway(savedEntries),
} = {}) {
  const view = render(
    <MemoryRouter initialEntries={[path]}>
      <GatewayContext.Provider value={gateway as unknown as GatewayClient}>
        <SidebarCollapseProvider>
          <ShellListProvider>
            <Sidebar presentation={presentation} />
            <PathProbe />
          </ShellListProvider>
        </SidebarCollapseProvider>
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return { view, gateway };
}

const pressTrigger = (el: HTMLElement) => {
  fireEvent.pointerDown(el, { button: 0 });
  fireEvent.pointerUp(el, { button: 0 });
  fireEvent.click(el, { button: 0 });
};

const chosenLabels = () =>
  [...document.querySelectorAll("nav[data-app-rail] [data-sidebar-touch-target][data-app-rail-chosen]")].map(
    (el) => el.getAttribute("aria-label"),
  );

const panelRows = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll<HTMLAnchorElement>("[data-sidebar-panel-row]")].map((row) => ({
    key: row.getAttribute("data-sidebar-panel-row"),
    label: row.querySelector("span")?.textContent?.trim(),
    href: row.getAttribute("href"),
  }));

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetAppRailOrderForTests();
  showSidebarLayout("ribbon");
  writeSidebarProjectScope("project");
  state.resetProject();
  state.activeFlowRuns = 0;
  state.trashCount = 0;
  state.signInMode = null;
  state.theme = "light";
  state.hintMounts = [];
  for (const name of ["ResizeObserver", "IntersectionObserver", "MutationObserver"]) {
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

afterEach(() => {
  showSidebarLayout("ribbon");
  cleanup();
  vi.restoreAllMocks();
});

describe("one-place partition of every page from Dashboard, Manage and the account panel", () => {
  it("places every old page on exactly one of the two panels, or through Administration (Runtime), with no overlap", () => {
    const childrenKeys = (key: string) =>
      (MAIN_NAV.find((node) => node.key === key)?.children ?? []).map((child) => child.key);
    const dashboardPages = childrenKeys("dashboard");
    const managePages = childrenKeys("manage");
    const oldAccountPages = [
      "admin-providers",
      "admin-routing",
      "admin-usage",
      "admin-agent-connections",
      "admin-vault",
      "admin-resources",
      "admin-maintenance",
      "admin-overview",
    ];
    const allLegacyPages = Array.from(new Set([...dashboardPages, ...managePages, ...oldAccountPages]));

    const settingsKeys = [...SETTINGS_ACTIVITY_KEYS, ...SETTINGS_AGENTS_DATA_KEYS, ...SETTINGS_ADMIN_KEYS];
    const accountKeys = [...ACCOUNT_OWN_PANEL_KEYS];
    const viaAdministration = ["admin-maintenance"];

    // No page appears on both panels or twice on the same panel.
    expect(new Set(settingsKeys).size).toBe(settingsKeys.length);
    expect(new Set(accountKeys).size).toBe(accountKeys.length);
    for (const key of accountKeys) expect(settingsKeys).not.toContain(key);

    // Every legacy page sits in exactly one bucket: Settings, his own panel, or Runtime via Administration.
    for (const key of allLegacyPages) {
      const places = [
        settingsKeys.includes(key as never) ? "settings" : null,
        accountKeys.includes(key as never) ? "account" : null,
        viaAdministration.includes(key) ? "administration" : null,
      ].filter(Boolean);
      expect(places, key).toHaveLength(1);
    }

    // Every key on both panels resolves to a real route in MAIN_NAV or ADMIN_NAV.
    const byKey = new Map<string, NavNode>();
    const walk = (list: readonly NavNode[]) => {
      for (const node of list) {
        byKey.set(node.key, node);
        if (node.children) walk(node.children);
      }
    };
    walk([...MAIN_NAV, ...ADMIN_NAV]);
    for (const key of [...settingsKeys, ...accountKeys]) {
      expect(byKey.get(key)?.to, key).toBeTruthy();
    }
  });

  it("gives Dashboard the four-panel LayoutDashboard icon in MAIN_NAV", () => {
    const dashboard = MAIN_NAV.find((node) => node.key === "dashboard");
    expect(dashboard?.icon).toBe(LayoutDashboard);
  });
});

describe("Settings panel and his own panel contents, order, gates, hints and active state", () => {
  it("renders Settings with Activity (Flows count), Agents and data, pinned Admin foot, exact order, geometry and no chevrons", () => {
    state.activeFlowRuns = 2;
    state.trashCount = 4;
    renderShell({ path: "/jobs" });

    // No live hints mount before a panel is opened.
    expect(state.hintMounts).toEqual([]);

    const cog = screen.getByRole("button", { name: "Settings" });
    const trash = screen.getByRole("link", { name: "Trash, 4 chats" });
    expect(cog.compareDocumentPosition(trash)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    pressTrigger(cog);
    const panel = screen.getByRole("dialog", { name: "Settings" });
    expect(panel).toHaveAttribute("data-sidebar-panel", "settings");
    expect(panelRows(panel)).toEqual([
      { key: "flows", label: "Flows", href: "/manage/flows" },
      { key: "jobs", label: "Jobs", href: "/jobs" },
      { key: "cron", label: "Scheduled", href: "/cron" },
      { key: "active-agents", label: "Active Agents", href: "/manage/active-agents/by-project" },
      { key: "agents", label: "Agents", href: "/agents" },
      { key: "teams", label: "Teams", href: "/manage/teams" },
      { key: "project", label: "Project", href: "/project" },
      { key: "memories", label: "Memories", href: "/manage/memories" },
      { key: "workspaces", label: "Files", href: "/workspaces" },
      { key: "contacts", label: "Contacts", href: "/manage/contacts" },
      { key: "apps", label: "Apps", href: "/apps" },
      { key: "admin-overview", label: "Administration", href: "/admin" },
      { key: "admin-providers", label: "Accounts & Pools", href: "/admin/accounts" },
      { key: "admin-routing", label: "Routing & Models", href: "/admin/routing" },
      { key: "admin-agent-connections", label: "Sharing", href: "/admin/agent-sharing" },
      { key: "admin-vault", label: "Vault", href: "/admin/vault" },
    ]);

    // Flows carries the running count, Jobs is marked current, Administration has a shield icon, no chevrons anywhere.
    const head = panel.querySelector<HTMLElement>("[data-sidebar-panel-head]")!;
    expect(head.className).toContain("pl-6");
    expect(head.className).not.toContain("pl-4");
    const scroller = panel.querySelector<HTMLElement>("[data-sidebar-panel-scroller]")!;
    expect(scroller.className).toContain("scrollbar-none");
    expect(scroller.className).not.toContain("pt-1");
    const flows = within(panel).getByRole("link", { name: "Flows, 2 running" });
    expect(flows.querySelector("[data-sidebar-panel-count]")).toHaveTextContent("2");
    expect(flows.className).toContain("text-[13px]");
    expect(flows.className).toContain("font-medium");
    const jobs = within(panel).getByRole("link", { name: "Jobs" });
    expect(jobs).toHaveAttribute("aria-current", "page");
    expect(jobs).toHaveAttribute("data-sidebar-navigation-current", "true");
    expect(jobs.className).toContain("bg-sidebar-primary");
    expect(jobs.className).toContain("h-9");
    expect(jobs.className).toContain("px-3.5");
    expect(jobs.className).toContain("text-[13px]");
    expect(jobs.className).toContain("font-medium");
    expect(jobs.closest("ul")?.className).toContain("gap-px");
    expect(panel.querySelector(".lucide-chevron-right")).toBeNull();
    expect(panel.querySelector('[data-sidebar-panel-row="admin-overview"] .lucide-shield')).not.toBeNull();

    // Admin sits pinned at the foot outside the top scroller, and hints mount single-line on Accounts & Pools and Sharing.
    const adminHeading = within(panel).getByRole("heading", { name: "Admin" });
    const adminFoot = adminHeading.closest("div")!;
    expect(adminFoot.className).toContain("shrink-0");
    expect(adminFoot.className).toContain("border-t");
    expect(adminFoot.className).toContain("bg-sidebar");
    expect(adminHeading.nextElementSibling?.className).toContain("gap-px");
    expect(panel.querySelector('[data-sidebar-panel-row="admin-providers"] [data-tile-hint-for="admin-providers"]')).toHaveAttribute(
      "data-single-line",
      "true",
    );
    expect(
      panel.querySelector('[data-sidebar-panel-row="admin-agent-connections"] [data-tile-hint-for="admin-agent-connections"]'),
    ).toHaveAttribute("data-single-line", "true");
    expect(state.hintMounts.map((m) => m.pageKey)).toContain("admin-providers");
    expect(state.hintMounts.map((m) => m.pageKey)).toContain("admin-agent-connections");
    expect(state.hintMounts.map((m) => m.pageKey)).not.toContain("admin-resources");
    expect(state.hintMounts.map((m) => m.pageKey)).not.toContain("admin-devices");
  });

  it("omits Project from Settings when All projects is active, and keeps Project across a transient disconnect", () => {
    state.resetProject({ allProjects: true, selectedProject: null, scopeProjectId: undefined });
    const first = renderShell({ path: "/" });
    pressTrigger(screen.getByRole("button", { name: "Settings" }));
    expect(panelRows(screen.getByRole("dialog", { name: "Settings" })).map((r) => r.key)).not.toContain("project");
    first.view.unmount();

    // Connected with concrete project -> disconnect drops features/projects momentarily -> Project stays visible.
    state.resetProject();
    const gw = makeGateway([], "connected");
    const { view } = renderShell({ path: "/", gateway: gw });
    pressTrigger(screen.getByRole("button", { name: "Settings" }));
    expect(panelRows(screen.getByRole("dialog", { name: "Settings" })).map((r) => r.key)).toContain("project");

    state.resetProject({ enabled: false, ready: false, selectedProject: null, projects: [] });
    act(() => {
      gw.setStatus("disconnected");
    });
    view.rerender(
      <MemoryRouter initialEntries={["/"]}>
        <GatewayContext.Provider value={gw as unknown as GatewayClient}>
          <SidebarCollapseProvider>
            <ShellListProvider>
              <Sidebar presentation="desktop" />
              <PathProbe />
            </ShellListProvider>
          </SidebarCollapseProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    expect(panelRows(screen.getByRole("dialog", { name: "Settings" })).map((r) => r.key)).toContain("project");
  });

  it("marks only Administration on /admin and only the deep Admin page on /admin/accounts", () => {
    const first = renderShell({ path: "/admin" });
    pressTrigger(screen.getByRole("button", { name: "Settings" }));
    const onOverview = screen.getByRole("dialog", { name: "Settings" });
    expect(within(onOverview).getByRole("link", { name: "Administration" })).toHaveAttribute("aria-current", "page");
    expect(within(onOverview).getByRole("link", { name: "Accounts & Pools" })).not.toHaveAttribute("aria-current");
    first.view.unmount();

    renderShell({ path: "/admin/accounts" });
    pressTrigger(screen.getByRole("button", { name: "Settings" }));
    const onAccounts = screen.getByRole("dialog", { name: "Settings" });
    expect(within(onAccounts).getByRole("link", { name: "Administration" })).not.toHaveAttribute("aria-current");
    expect(within(onAccounts).getByRole("link", { name: "Accounts & Pools" })).toHaveAttribute("aria-current", "page");
  });

  it("renders his own panel with identity header, white contact card button, five Admin pages with hints, Theme, conditional Player One account, Help and Log out", async () => {
    state.signInMode = "platform";
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    renderShell({ path: "/admin/resources" });

    const accountBtn = screen.getByRole("button", { name: "Claire, account" });
    pressTrigger(accountBtn);
    const panel = screen.getByRole("dialog", { name: "Your account" });
    expect(panel).toHaveAttribute("data-sidebar-panel", "account");

    // Header holds picture, name and line at 16px left inset beside the holder's close button; white 36px contact card button sits below.
    const head = panel.querySelector<HTMLElement>("[data-sidebar-panel-head]")!;
    expect(head.className).toContain("pl-4");
    expect(head.className).not.toContain("pl-6");
    expect(head).toHaveTextContent("Claire Bennett");
    expect(head).toHaveTextContent("Studio lead");
    expect(within(head).getByRole("button", { name: "Close" })).toBeInTheDocument();
    const scroller = panel.querySelector<HTMLElement>("[data-sidebar-panel-scroller]")!;
    expect(scroller.className).toContain("scrollbar-none");
    expect(scroller.className).not.toContain("pt-1");
    const cardLink = within(panel).getByRole("link", { name: "Open your contact card" });
    expect(cardLink).toHaveAttribute("href", "/manage/contacts?list=list_main&contact=op-card");
    expect(cardLink.className).toContain("h-9");
    expect(cardLink.className).toContain("text-[13px]");
    expect(cardLink.className).toContain("font-medium");
    expect(cardLink.className).toContain("bg-card");
    expect(cardLink.className).toContain("shadow-surface");
    expect(cardLink.parentElement?.className).toContain("px-4");
    expect(cardLink.parentElement?.className).toContain("pt-[5px]");
    expect(cardLink.parentElement?.className).toContain("pb-[18px]");

    expect(panelRows(panel)).toEqual([
      { key: "admin-usage", label: "Usage", href: "/admin/usage" },
      { key: "admin-resources", label: "Resources", href: "/admin/resources" },
      { key: "admin-external-connections", label: "Connections", href: "/admin/connections" },
      { key: "admin-phone-lines", label: "Phone lines", href: "/admin/phone-lines" },
      { key: "admin-devices", label: "Devices", href: "/admin/devices" },
    ]);
    const resources = within(panel).getByRole("link", { name: "Resources" });
    expect(resources).toHaveAttribute("aria-current", "page");
    expect(resources.className).toContain("text-[13px]");
    expect(resources.className).toContain("font-medium");
    expect(resources.closest("ul")?.className).toContain("gap-1");
    expect(panel.querySelector('[data-sidebar-panel-row="admin-resources"] [data-tile-hint-for="admin-resources"]')).toHaveAttribute(
      "data-single-line",
      "true",
    );
    expect(panel.querySelector('[data-sidebar-panel-row="admin-devices"] [data-tile-hint-for="admin-devices"]')).toHaveAttribute(
      "data-single-line",
      "true",
    );

    // Choosing a theme keeps the panel open.
    fireEvent.click(within(panel).getByRole("radio", { name: "Dark" }));
    expect(state.setTheme).toHaveBeenCalledWith("dark");
    expect(screen.getByRole("dialog", { name: "Your account" })).toBeInTheDocument();

    // Player One account link shows for platform sign-in with external target, 13px medium, 37px step in foot.
    const accountLink = within(panel).getByRole("link", { name: /^Player One account/ });
    expect(accountLink).toHaveAttribute("href", "https://dashboard.1p.dev");
    expect(accountLink).toHaveAttribute("target", "_blank");
    expect(accountLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(accountLink.className).toContain("text-[13px]");
    expect(accountLink.className).toContain("font-medium");
    expect(accountLink.parentElement?.className).toContain("gap-px");
    expect(within(panel).queryByRole("link", { name: /^Dashboard/ })).toBeNull();

    // Help opens help URL, closes the panel, and returns focus to the account icon.
    fireEvent.click(within(panel).getByRole("button", { name: "Help" }));
    expect(openSpy).toHaveBeenCalledWith("https://help.example.test/", "_blank", expect.stringContaining("noopener"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(accountBtn);

    // Log out sits alone under a divider, closes the panel, and runs the single shared logout path.
    pressTrigger(accountBtn);
    const reopened = screen.getByRole("dialog", { name: "Your account" });
    const logoutBtn = within(reopened).getByRole("button", { name: "Log out" });
    expect(logoutBtn.previousElementSibling?.tagName).toBe("HR");
    fireEvent.click(logoutBtn);
    await waitFor(() => expect(state.saveConfig).toHaveBeenCalledWith({ ...defaultConfig }));
    expect(state.clearAllDeviceTokens).toHaveBeenCalledOnce();
    expect(state.disconnect).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hides Player One account when not using platform sign-in", () => {
    state.signInMode = "password";
    renderShell({ path: "/" });
    pressTrigger(screen.getByRole("button", { name: "Claire, account" }));
    expect(within(screen.getByRole("dialog", { name: "Your account" })).queryByRole("link", { name: /^Player One account/ })).toBeNull();
  });
});

describe("desktop ribbon behaviour: Dashboard, Manage omitted, chosen icon, and all six one-press swaps", () => {
  it("opens Dashboard at a press, shows its hover label, and never draws Manage even when saved", async () => {
    renderShell({
      path: "/",
      savedEntries: [
        { kind: "builtin", ref: "chats" },
        { kind: "builtin", ref: "inbox" },
        { kind: "builtin", ref: "dashboard" },
        { kind: "builtin", ref: "manage" },
      ],
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Manage" })).toBeNull();
    const dashboard = screen.getByRole("link", { name: "Dashboard" });
    expect(dashboard.querySelector(".lucide-layout-dashboard")).not.toBeNull();
    expect(dashboard).not.toHaveAttribute("aria-haspopup");

    fireEvent.keyDown(document, { key: "Tab" });
    act(() => dashboard.focus());
    expect(document.querySelector("[data-app-rail-label-text]")).toHaveTextContent(/^Dashboard$/);

    fireEvent.click(dashboard);
    expect(screen.getByTestId("loc")).toHaveTextContent("/dashboard");
    // Dashboard lights its own icon, not the project entry.
    expect(chosenLabels()).toEqual(["Dashboard"]);
  });

  it("swaps between Projects, Settings and Account in one press (pointerdown + click) in all six directions, updates chosen icon and focus, and restores the route's icon on close", () => {
    renderShell({ path: "/" });
    const triggers = {
      projects: screen.getByRole("button", { name: "Harbour" }),
      settings: screen.getByRole("button", { name: "Settings" }),
      account: screen.getByRole("button", { name: "Claire, account" }),
    };
    const dialogNames = {
      projects: "Projects",
      settings: "Settings",
      account: "Your account",
    } as const;
    const chosenNames = {
      projects: "Harbour",
      settings: "Settings",
      account: "Claire, account",
    } as const;

    expect(chosenLabels()).toEqual(["Chats"]);

    const pairs: Array<[keyof typeof triggers, keyof typeof triggers]> = [
      ["projects", "settings"],
      ["projects", "account"],
      ["settings", "projects"],
      ["settings", "account"],
      ["account", "projects"],
      ["account", "settings"],
    ];

    for (const [from, to] of pairs) {
      pressTrigger(triggers[from]);
      expect(screen.getByRole("dialog", { name: dialogNames[from] })).toBeInTheDocument();
      expect(chosenLabels()).toEqual([chosenNames[from]]);

      // One press (pointerdown + click) on the other fixed icon must swap directly, never end with nothing open.
      pressTrigger(triggers[to]);
      const targetDialog = screen.getByRole("dialog", { name: dialogNames[to] });
      expect(targetDialog).toBeInTheDocument();
      expect(chosenLabels()).toEqual([chosenNames[to]]);
      expect(targetDialog.contains(document.activeElement)).toBe(true);

      // Escape closes the swapped-to panel and returns focus to the swapped-to trigger (not the previous one).
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(triggers[to]);
      expect(chosenLabels()).toEqual(["Chats"]);
    }

    // Pressing the same icon again (pointerdown + click) toggles each panel closed cleanly.
    for (const id of ["projects", "settings", "account"] as const) {
      pressTrigger(triggers[id]);
      expect(screen.getByRole("dialog", { name: dialogNames[id] })).toBeInTheDocument();
      pressTrigger(triggers[id]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(chosenLabels()).toEqual(["Chats"]);
    }
  });

  it("opens the same two panels as full-height phone sheets in the phone drawer and covering Compact Sidebar", async () => {
    // Phone drawer: draws two zones with logo, project entry and Settings cog, and opens both panels as phone sheets.
    const drawerRun = renderShell({ path: "/", presentation: "drawer" });
    const drawerRail = document.querySelector<HTMLElement>('[data-app-rail="drawer"]')!;
    expect(drawerRail.querySelector("[data-app-rail-settings]")).not.toBeNull();
    expect(within(drawerRail).queryByRole("button", { name: "Manage" })).toBeNull();
    expect(within(drawerRail).getByRole("link", { name: "Dashboard" })).toBeInTheDocument();
    fireEvent.click(within(drawerRail).getByRole("button", { name: "Settings" }));
    const drawerSettings = await screen.findByRole("dialog", { name: "Settings" });
    expect(drawerSettings).toHaveAttribute("data-phone-panel-sheet", "settings");
    expect(drawerSettings.querySelectorAll("[data-sidebar-panel-row]")).toHaveLength(16);
    fireEvent.keyDown(drawerSettings, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    fireEvent.click(within(drawerRail).getByRole("button", { name: "Claire, account" }));
    const drawerAccount = await screen.findByRole("dialog", { name: "Your account" });
    expect(drawerAccount).toHaveAttribute("data-phone-panel-sheet", "account");
    expect(drawerAccount.querySelectorAll("[data-sidebar-panel-row]")).toHaveLength(5);
    drawerRun.view.unmount();

    // Compact Sidebar: keeps Manage & Dashboard in NavMenu, adds a Settings cog at the foot, and opens both panels covering the sidebar.
    showSidebarLayout("compact");
    renderShell({ path: "/" });
    expect(document.querySelector("[data-app-rail]")).toBeNull();
    expect(screen.getByRole("button", { name: "Manage" })).toBeInTheDocument();
    const compactDashboard = screen.getByRole("link", { name: "Dashboard" });
    expect(compactDashboard.querySelector(".lucide-layout-dashboard")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const compactSettings = await screen.findByRole("dialog", { name: "Settings" });
    expect(compactSettings).toHaveAttribute("data-sidebar-panel", "settings");
    expect(compactSettings.style.left).toBe("0px");
    expect(compactSettings.querySelectorAll("[data-sidebar-panel-row]")).toHaveLength(16);
    fireEvent.keyDown(compactSettings, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /Claire Bennett/ }));
    const compactAccount = await screen.findByRole("dialog", { name: "Your account" });
    expect(compactAccount).toHaveAttribute("data-sidebar-panel", "account");
    expect(compactAccount.style.left).toBe("0px");
    expect(compactAccount.querySelectorAll("[data-sidebar-panel-row]")).toHaveLength(5);
  });
});
