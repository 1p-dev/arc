/** @vitest-environment jsdom */

import { useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRailLogo } from "@/components/app-rail/AppRailLogo";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { resetAppRailOrderForTests } from "@/components/app-rail/useAppRailOrder";
import { ShellListProvider, useShellList } from "@/components/shell/shell-list";
import { MAIN_CONTENT_ID } from "@/components/shell/SkipToContent";
import { SidebarChatSearch } from "@/components/sidebar/chat-search/SidebarChatSearch";
import { SidebarFrame, RAIL_TIGHT_MAX_PX, type SidebarPanel } from "@/components/sidebar/SidebarFrame";
import Sidebar from "@/components/sidebar/Sidebar";
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";
import { PEEK_CLOSE_MS } from "@/hooks/useSidebarPeek";
import { showSidebarLayout } from "@/lib/sidebar-layout";
import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";

const siteState = vi.hoisted(() => ({
  ready: true,
  siteIconUrl: undefined as string | undefined,
  siteLogoUrl: undefined as string | undefined,
}));

const projectState = vi.hoisted(() => {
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
    value: {} as Record<string, unknown>,
    reset(over: Record<string, unknown> = {}) {
      this.value = {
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

const sessionState = vi.hoisted(() => ({
  resetChat: vi.fn(),
  clearSession: vi.fn(),
  setSelectedAgentId: vi.fn(),
  selectedAgentId: "main" as string | null,
}));

const chatMounts = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({
    settings: { siteName: "Acme", siteDescription: "" },
    ready: siteState.ready,
    siteIconUrl: siteState.siteIconUrl,
    siteLogoUrl: siteState.siteLogoUrl,
    update: vi.fn(),
  }),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => projectState.value }));
vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => sessionState,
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
vi.mock("@/hooks/useChatTrashCount", () => ({ useChatTrashCount: () => 0 }));
vi.mock("@/hooks/useChatsNeedingYou", () => ({ useChatsNeedingYou: () => new Set<string>() }));
vi.mock("@/hooks/useFlowRuns", () => ({ useActiveFlowRunCount: () => 0 }));
vi.mock("@/contexts/DevModeContext", () => ({ useDevMode: () => ({ devMode: false }) }));
vi.mock("@/contexts/DevelopmentModeContext", () => ({
  DEVELOPMENT_ENABLED: false,
  useDevelopmentMode: () => ({ developmentMode: false }),
}));
vi.mock("@/hooks/usePromptCaptureEnabled", () => ({ usePromptCaptureEnabled: () => ({ enabled: false }) }));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({
    displayName: "Ada Example",
    description: "Head of AI",
    initials: "AE",
    cardPath: "/manage/contacts",
  }),
}));
vi.mock("@/components/sidebar/recent-chats/SidebarRecentChats", async () => {
  const { useEffect } = await import("react");
  return {
    SidebarRecentChats: ({ topRowEnd }: { topRowEnd?: ReactNode }) => {
      useEffect(() => {
        chatMounts.count += 1;
      }, []);
      return (
        <div data-testid="chat-list" data-sidebar-chat-list>
          {topRowEnd ? <div data-sidebar-search-row="">{topRowEnd}</div> : null}
        </div>
      );
    },
  };
});

const RAIL_PX = RAIL_STRIP_PX.desktop;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetAppRailOrderForTests();
  showSidebarLayout("ribbon");
  writeSidebarProjectScope("project");
  siteState.ready = true;
  siteState.siteIconUrl = undefined;
  siteState.siteLogoUrl = undefined;
  projectState.reset();
  chatMounts.count = 0;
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
  vi.useRealTimers();
});

describe("AppRailLogo", () => {
  it("holds an empty slot until site settings are ready, then keeps the logo across reconnects", () => {
    siteState.ready = false;
    siteState.siteIconUrl = "https://example.test/__branding__/icon-512.png";
    const view = render(<AppRailLogo />);
    expect(document.querySelector('[data-app-rail-logo="pending"]')).not.toBeNull();
    expect(document.querySelector('[data-app-rail-logo="mark"]')).toBeNull();
    expect(document.querySelector("svg")).toBeNull();
    expect(document.querySelector("img")).toBeNull();

    siteState.ready = true;
    view.rerender(<AppRailLogo />);
    const icon = document.querySelector<HTMLImageElement>('[data-app-rail-logo="icon"]')!;
    expect(icon).not.toBeNull();
    expect(icon.src).toBe("https://example.test/__branding__/icon-512.png");

    // On a disconnect/reconnect `ready` returns to false while settings stay: keep the same logo picture.
    siteState.ready = false;
    view.rerender(<AppRailLogo />);
    expect(document.querySelector('[data-app-rail-logo="pending"]')).toBeNull();
    expect(document.querySelector<HTMLImageElement>('[data-app-rail-logo="icon"]')?.src).toBe(
      "https://example.test/__branding__/icon-512.png",
    );
  });

  it("renders Branding app icon first, display logo inside a dark tile second, and 1p mark fallback in the same dark tile without padding, never as a button or entry", () => {
    siteState.siteIconUrl = "https://example.test/__branding__/icon-512.png";
    siteState.siteLogoUrl = "https://example.test/__branding__/logo.png";
    const view = render(<AppRailLogo />);
    const icon = document.querySelector<HTMLImageElement>('[data-app-rail-logo="icon"]')!;
    expect(icon).not.toBeNull();
    expect(icon.src).toBe("https://example.test/__branding__/icon-512.png");
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.querySelector("[data-app-rail-entry]")).toBeNull();

    // Falling back when app icon fails to load shows the display logo inside a dark tile.
    fireEvent.error(icon);
    const logoTile = document.querySelector<HTMLElement>('[data-app-rail-logo="logo"]')!;
    expect(logoTile).not.toBeNull();
    expect(logoTile.className).toContain("bg-[#121A2D]");
    expect(logoTile.className).toContain("rounded-xl");
    expect(logoTile.className).toContain("p-1");
    const logoImg = logoTile.querySelector("img")!;
    expect(logoImg.src).toBe("https://example.test/__branding__/logo.png");
    expect(logoImg.className).toContain("object-contain");

    // Falling back again shows the 1p mark in the same dark rounded-xl tile, without padding.
    fireEvent.error(logoImg);
    const markTile = document.querySelector<HTMLElement>('[data-app-rail-logo="mark"]')!;
    expect(markTile).not.toBeNull();
    expect(markTile.className).toContain("bg-[#121A2D]");
    expect(markTile.className).toContain("rounded-xl");
    expect(markTile.className).not.toContain("p-1");
    expect(markTile.querySelector("svg")).not.toBeNull();

    view.unmount();

    // With neither URL set, renders the 1p mark directly.
    siteState.siteIconUrl = undefined;
    siteState.siteLogoUrl = undefined;
    render(<AppRailLogo />);
    expect(document.querySelector('[data-app-rail-logo="mark"] svg')).not.toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("SidebarPanelHolder in SidebarFrame", () => {
  function FrameHarness({
    initialPath = "/",
    pageListWidth,
    initialHidden = false,
  }: {
    initialPath?: string;
    pageListWidth?: number;
    initialHidden?: boolean;
  }) {
    if (initialHidden) localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    function Inner() {
      const { hidden, overrideHidden, requestHide, setPreviewActive } = useSidebarCollapse();
      const navigate = useNavigate();
      const location = useLocation();
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement>(null);
      const pagePortal = useShellList(
        pageListWidth ? { width: pageListWidth, content: <div data-testid="inbox-list">Inbox list</div> } : undefined,
      );
      const panel: SidebarPanel | null = open
        ? {
            id: "projects",
            title: "Projects",
            triggerRef,
            onClose: () => setOpen(false),
            content: (
              <div>
                <button type="button" data-sidebar-panel-autofocus onClick={() => setOpen(false)}>
                  Pick Harbour
                </button>
              </div>
            ),
          }
        : null;
      return (
        <>
          <SidebarFrame
            rail={{
              width: RAIL_PX,
              content: (
                <button ref={triggerRef} type="button" onClick={() => setOpen((was) => !was)}>
                  Open panel
                </button>
              ),
            }}
            panel={panel}
            hidden={hidden || overrideHidden}
            onClickCapture={() => undefined}
          >
            <div data-testid="frame-chat-list">chats</div>
          </SidebarFrame>
          {pagePortal}
          <div data-testid="outside">outside</div>
          <button type="button" onClick={() => navigate("/dashboard")}>
            go dashboard
          </button>
          <button type="button" onClick={() => navigate("/inbox")}>
            go inbox
          </button>
          <button
            type="button"
            onClick={() => {
              requestHide();
              setPreviewActive(true);
            }}
          >
            open tabs
          </button>
          <output data-testid="path">{location.pathname}</output>
        </>
      );
    }
    return (
      <MemoryRouter initialEntries={[initialPath]}>
        <SidebarCollapseProvider>
          <ShellListProvider>
            <Inner />
          </ShellListProvider>
        </SidebarCollapseProvider>
      </MemoryRouter>
    );
  }

  it("covers the visible chat list at its width, hides the sidebar icon, keeps the list mounted, and closes all ways with focus management", () => {
    render(<FrameHarness initialPath="/" />);
    const listNode = screen.getByTestId("frame-chat-list");
    const trigger = screen.getByRole("button", { name: "Open panel" });
    expect(document.querySelector("[data-sidebar-toggle]")).not.toBeNull();

    // Open: covers list, hides toggle icon, focuses inside panel.
    fireEvent.click(trigger);
    const panel = screen.getByRole("dialog", { name: "Projects" });
    expect(panel).toHaveAttribute("data-sidebar-panel", "projects");
    expect(panel).toHaveAttribute("data-sidebar-panel-mode", "cover");
    expect(panel.style.left).toBe(`${RAIL_PX}px`);
    expect(panel.style.width).toBe(`${SIDEBAR_DEFAULT_WIDTH}px`);
    expect(panel).toHaveClass("border-r", "border-sidebar-border");
    const head = panel.querySelector<HTMLElement>("[data-sidebar-panel-head]")!;
    expect(head.className).toContain("pl-6");
    expect(head.className).toContain("pr-4");
    expect(head.className).toContain("pt-4");
    const closeBtn = within(panel).getByRole("button", { name: "Close" });
    expect(closeBtn.className).toContain("h-[30px]");
    expect(closeBtn.className).toContain("w-[30px]");
    expect(closeBtn.className).toContain("rounded-[8px]");
    expect(document.querySelector("[data-sidebar-toggle]")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Pick Harbour" }));
    expect(screen.getByTestId("frame-chat-list")).toBe(listNode);

    // Close by close button -> returns focus to trigger.
    fireEvent.click(closeBtn);
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector("[data-sidebar-toggle]")).not.toBeNull();

    // Close by Escape -> returns focus to trigger.
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Close by second press on trigger (pointerdown + click must not double-toggle).
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();

    // Close by press outside.
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();

    // Close by route change.
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "go inbox" }));
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
    expect(screen.getByTestId("frame-chat-list")).toBe(listNode);
  });

  it("floats over a hidden list or no-list page, does not pin on press inside, and does not close when pointer leaves", () => {
    vi.useFakeTimers();
    render(<FrameHarness initialPath="/" initialHidden />);
    const aside = document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
    expect(aside).toHaveAttribute("data-sidebar-state", "hidden");

    fireEvent.click(screen.getByRole("button", { name: "Open panel" }));
    const panel = screen.getByRole("dialog", { name: "Projects" });
    expect(panel).toHaveAttribute("data-sidebar-panel-mode", "float");
    expect(panel).toHaveClass("shadow-floating");
    expect(document.querySelector("[data-sidebar-toggle]")).toBeNull();

    // Pointer moving away does not close the panel.
    const move = new MouseEvent("pointermove", { clientX: 900, clientY: 400, bubbles: true });
    Object.defineProperty(move, "pointerType", { value: "mouse" });
    act(() => {
      document.dispatchEvent(move);
      vi.advanceTimersByTime(PEEK_CLOSE_MS + 300);
    });
    expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();

    // Pressing inside the panel does not pin the hidden list.
    fireEvent.click(panel);
    expect(aside).toHaveAttribute("data-sidebar-state", "hidden");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("1");

    // On a page with no list, panel floats too.
    fireEvent.click(screen.getByRole("button", { name: "go dashboard" }));
    expect(document.querySelector("[data-sidebar-toggle]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open panel" }));
    expect(screen.getByRole("dialog", { name: "Projects" })).toHaveAttribute("data-sidebar-panel-mode", "float");
  });

  it("covers a page's own wider list (Inbox) at the panel's own width, not the Inbox list's", () => {
    render(<FrameHarness initialPath="/inbox/entry-1" pageListWidth={500} />);
    const aside = document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
    expect(aside.style.width).toBe("500px");

    fireEvent.click(screen.getByRole("button", { name: "Open panel" }));
    const panel = screen.getByRole("dialog", { name: "Projects" });
    expect(panel.style.width).toBe(`${SIDEBAR_DEFAULT_WIDTH}px`);
    expect(panel).toHaveClass("shadow-floating");
    expect(screen.getByTestId("inbox-list")).toBeInTheDocument();
  });

  it("closes when focus moves into an iframe outside the panel (even a tick after blur), and stays open when the browser window alone blurs", () => {
    vi.useFakeTimers();
    render(
      <>
        <FrameHarness initialPath="/" />
        <iframe title="Preview app" data-testid="outside-iframe" tabIndex={0} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open panel" }));
    expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();

    // Leaving the browser window alone (focus stays inside the panel, not on an iframe) keeps the panel open.
    fireEvent(window, new Event("blur"));
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();

    // Clicking into an app/preview iframe blurs window and moves activeElement to the iframe (a tick later in Firefox) -> closes panel.
    const frame = screen.getByTestId("outside-iframe");
    fireEvent(window, new Event("blur"));
    act(() => {
      frame.focus();
      vi.advanceTimersByTime(0);
    });
    expect(document.activeElement).toBe(frame);
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
  });

  it("keeps the rail visible beside an open panel in tight space and keeps focus on screen when Escape closes it", () => {
    const prevWidth = window.innerWidth;
    window.innerWidth = RAIL_TIGHT_MAX_PX;
    try {
      render(<FrameHarness initialPath="/chat/agent/main/aa/one" />);
      const railPlace = () => document.querySelector<HTMLElement>("[data-shell-rail-place]")!;

      // 1. Open tabs in tight space: the rail leaves the page, hidden and inert.
      fireEvent.click(screen.getByRole("button", { name: "open tabs" }));
      expect(railPlace()).toHaveAttribute("data-shell-rail-place", "hidden");
      expect(railPlace()).toHaveAttribute("aria-hidden", "true");
      expect(railPlace()).toHaveAttribute("inert");
      expect(screen.queryByRole("button", { name: "Open panel" })).toBeNull();

      // 2. Float the ribbon out with the top-left icon.
      fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
      expect(railPlace()).toHaveAttribute("data-shell-rail-place", "peek");
      const openPanel = screen.getByRole("button", { name: "Open panel" });

      // 3. Open the panel from the floated ribbon: rail stays out beside it.
      fireEvent.click(openPanel);
      expect(railPlace()).toHaveAttribute("data-shell-rail-place", "peek");
      expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();

      // 4. Escape closes the panel and leaves focus on screen (never inside an inert/hidden rail).
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
      expect(railPlace()).toHaveAttribute("data-shell-rail-place", "peek");
      expect(document.activeElement).toBe(openPanel);
      expect(document.activeElement?.closest("[inert], [aria-hidden='true']")).toBeNull();
    } finally {
      window.innerWidth = prevWidth;
    }
  });
});

describe("Sidebar integration: project entry, Projects panel, single-row top, drawer and Compact Sidebar", () => {
  function AppShell({ path = "/", presentation = "desktop" }: { path?: string; presentation?: "desktop" | "drawer" }) {
    function PathProbe() {
      return <output data-testid="loc">{useLocation().pathname}</output>;
    }
    return (
      <MemoryRouter initialEntries={[path]}>
        <SidebarCollapseProvider>
          <ShellListProvider>
            <Sidebar presentation={presentation} />
            <PathProbe />
          </ShellListProvider>
        </SidebarCollapseProvider>
      </MemoryRouter>
    );
  }

  it("opens Projects from the fixed project entry, switches to a project's chats screen on pick, and stays on All projects", () => {
    render(<AppShell path="/dashboard" />);
    const projectBtn = document.querySelector<HTMLButtonElement>("[data-app-rail-project] button")!;
    expect(projectBtn).toHaveAttribute("aria-label", "Harbour");
    expect(chatMounts.count).toBe(1);

    fireEvent.click(projectBtn);
    const panel = screen.getByRole("dialog", { name: "Projects" });
    expect(panel).toHaveAttribute("data-sidebar-panel-mode", "float");
    expect(projectBtn).toHaveAttribute("data-app-rail-chosen");
    expect(projectBtn).toHaveAttribute("aria-expanded", "true");
    // All projects row uses the branching icon in ordinary tone, not red.
    const allOption = within(panel).getByRole("option", { name: "All projects" });
    expect(allOption.querySelector("svg")).not.toHaveClass("text-destructive");

    // Picking All projects closes the panel, stays on /dashboard, and returns focus to the project entry.
    fireEvent.click(allOption);
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
    expect(projectState.value.setAllProjects).toHaveBeenCalledWith(true);
    expect(screen.getByTestId("loc")).toHaveTextContent("/dashboard");
    expect(document.activeElement).toBe(projectBtn);

    // Picking a concrete project closes the panel, opens its chats screen, and returns focus to the project entry when no composer is on screen.
    fireEvent.click(projectBtn);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Projects" })).getByRole("option", { name: "Orchard" }));
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
    expect(projectState.value.setSelectedProjectId).toHaveBeenCalledWith("orchard");
    expect(screen.getByTestId("loc")).toHaveTextContent("/");
    expect(document.activeElement).toBe(projectBtn);
    expect(chatMounts.count).toBe(1);
  });

  it("focuses the new-chat composer when picking a project on a chat page with a message box on screen", () => {
    render(
      <>
        <AppShell path="/" />
        <main id={MAIN_CONTENT_ID}>
          <div className="composer-root">
            <textarea aria-label="Message" />
          </div>
        </main>
      </>,
    );
    const projectBtn = document.querySelector<HTMLButtonElement>("[data-app-rail-project] button")!;
    fireEvent.click(projectBtn);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Projects" })).getByRole("option", { name: "Orchard" }));
    expect(screen.queryByRole("dialog", { name: "Projects" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("shows no project entry with projects off, puts logo and project entry on the drawer rail, and keeps Compact Sidebar unchanged", () => {
    projectState.reset({ enabled: false, projects: [], selectedProject: null });
    const view = render(<AppShell path="/" />);
    expect(document.querySelector("[data-app-rail-project]")).toBeNull();
    view.unmount();

    // Phone drawer: logo and fixed project entry stand on the rail, no selector row above the list, no retired All.
    projectState.reset();
    const drawerView = render(<AppShell path="/" presentation="drawer" />);
    const drawerRail = document.querySelector<HTMLElement>('[data-app-rail="drawer"]')!;
    expect(drawerRail.querySelector("[data-app-rail-logo]")).not.toBeNull();
    expect(drawerRail.querySelector("[data-app-rail-project]")).not.toBeNull();
    expect(document.querySelector("[data-sidebar-title-row]")).toBeNull();
    expect(within(drawerRail).queryByRole("button", { name: "All" })).toBeNull();
    expect(within(drawerRail).getByRole("link", { name: "Inbox" })).toBeInTheDocument();
    drawerView.unmount();

    // Compact Sidebar unchanged: keeps selector row and toggle at left-3 without rail.
    showSidebarLayout("compact");
    render(<AppShell path="/" />);
    expect(document.querySelector("[data-app-rail]")).toBeNull();
    expect(document.querySelector("[data-sidebar-title-row]")).not.toBeNull();
    expect(document.querySelector<HTMLElement>("[data-sidebar-toggle-holder]")!.style.getPropertyValue("--tw-translate-x")).toBe("");
  });

  it("renders a single-row chat list top (search box + filter + pencil) with no selector above it", () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <SidebarChatSearch
          enabled
          pickingAgent={false}
          filterMenu={<button type="button">Filter</button>}
          topRowEnd={<a href="/">New chat</a>}
          quickFilters={{ filter: DEFAULT_SIDEBAR_FILTER, onFilter: () => {}, unread: null, agentName: null, onDropAgent: () => {} }}
          scope={{ agentId: null, projectId: undefined }}
          scopeReady
          activeKey={null}
          showPins={false}
          participated={false}
          agentNameOf={() => "Main"}
          needsYouKeys={new Set()}
          onOpen={() => {}}
        >
          <div>rows</div>
        </SidebarChatSearch>
      </MemoryRouter>,
    );
    const row = document.querySelector<HTMLElement>("[data-sidebar-search-row]")!;
    expect(row).not.toBeNull();
    expect(row.className).toContain("h-[52px]");
    expect(row.className).toContain("pl-12");
    expect(row.className).toContain("pr-2.5");
    expect(within(row).getByRole("searchbox", { name: "Search chats" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Filter" })).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "New chat" })).toBeInTheDocument();
    expect(document.querySelector("[data-sidebar-title-row]")).toBeNull();
  });
});
