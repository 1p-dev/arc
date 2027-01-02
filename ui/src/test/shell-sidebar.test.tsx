/** @vitest-environment jsdom */

import { Profiler, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The left of the app put together: the app rail with the pages, the projects and the person, and the list beside it
 * with its title row, the one icon at the top left with its labels per state, the aside that stays mounted while it
 * hides and peeks, the hidden choice under aa:sidebarHidden, a job page's own say over it, and the phone's drawer. The
 * chat list is a stub with a mount counter: the frame mounts it once and never again, and it has tests of its own. The
 * rail's own tests are in components/app-rail/, and its place in the frame is in sidebar-frame-rail.test.tsx.
 */

const scope = vi.hoisted(() => {
  const project = {
    id: "project-1",
    name: "Client Launch",
    description: "Launch plan",
    avatar: { kind: "default" as const },
    createdAt: "2026-07-11T00:00:00.000Z",
    updatedAt: "2026-07-11T00:00:00.000Z",
    counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
  };
  const concrete = () => ({
    enabled: true,
    projects: [project],
    loading: false,
    ready: true,
    allProjects: false,
    lastProjectId: project.id,
    selectedProject: project,
    selectedProjectId: project.id,
    scopeProjectId: project.id,
    pinnedProjectIds: new Set<string>(),
    canPinProjects: true,
    setProjectPinned: vi.fn(async () => undefined),
    setSelectedProjectId: vi.fn(),
    setAllProjects: vi.fn(),
  });
  return { project, concrete, value: concrete() as Record<string, unknown> };
});
const trash = vi.hoisted(() => ({ count: 0 }));
/** How many times the chat list stub has mounted since the test began. */
const chatList = vi.hoisted(() => ({ mounts: 0 }));

vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({
    settings: { siteName: "Acme", siteDescription: "", helpUrl: "", hasSiteLogo: false, hasSiteIcon: false },
    ready: true,
    update: vi.fn(),
  }),
}));
vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: vi.fn(), clearSession: vi.fn(), setSelectedAgentId: vi.fn(), selectedAgentId: "main" }),
  useOptionalSession: () => null,
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => scope.value }));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: [] }, loading: false }),
  useAgentList: () => [],
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgentsState: (agents: unknown[]) => ({ agents, ready: true }),
}));
vi.mock("@/hooks/useChatTrashCount", () => ({ useChatTrashCount: () => trash.count }));
// Which chats wait for the person reads the Inbox and has tests of its own (chats-needing-you.test.tsx).
vi.mock("@/hooks/useChatsNeedingYou", () => ({ useChatsNeedingYou: () => new Set() }));
vi.mock("@/hooks/useFlowRuns", () => ({ useActiveFlowRunCount: () => 0 }));
vi.mock("@/contexts/DevModeContext", () => ({ useDevMode: () => ({ devMode: false }) }));
vi.mock("@/contexts/DevelopmentModeContext", () => ({
  DEVELOPMENT_ENABLED: false,
  useDevelopmentMode: () => ({ developmentMode: false }),
}));
vi.mock("@/hooks/usePromptCaptureEnabled", () => ({ usePromptCaptureEnabled: () => ({ enabled: false }) }));
const signIn = vi.hoisted(() => ({ mode: null as "password" | "platform" | null }));
vi.mock("@/lib/sign-in-mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sign-in-mode")>()),
  useSignInMode: () => signIn.mode,
}));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({
    displayName: "Ada Example",
    description: "Head of AI",
    initials: "AE",
    cardPath: "/manage/contacts?list=list_main&contact=op-card",
  }),
}));
// The account panel's tiles mount the hubs' live hints, which read the runtime
// and have their own tests (admin-hubs.test.tsx); here a hint is its key.
vi.mock("@/pages/admin/hub/tile-hints", () => ({
  TileHintFor: ({ pageKey }: { pageKey: string }) => <span data-tile-hint-for={pageKey} />,
}));
vi.mock("@/components/sidebar/recent-chats/SidebarRecentChats", async () => {
  const { useEffect } = await import("react");
  return {
    SidebarRecentChats: ({
      topContent,
      topRowEnd,
      onSearchOpenChange,
    }: {
      topContent?: ReactNode;
      topRowEnd?: ReactNode;
      onSearchOpenChange?: (open: boolean) => void;
    }) => {
      useEffect(() => {
        chatList.mounts += 1;
      }, []);
      return (
        <div data-testid="chat-list" data-sidebar-chat-list>
          {topRowEnd ? <div data-sidebar-search-row="">{topRowEnd}</div> : null}
          {topContent}
          {onSearchOpenChange ? (
            <>
              <button type="button" data-testid="mock-search-open" onClick={() => onSearchOpenChange(true)}>open search</button>
              <button type="button" data-testid="mock-search-close" onClick={() => onSearchOpenChange(false)}>close search</button>
            </>
          ) : null}
        </div>
      );
    },
  };
});

import type { SavedRailEntry } from "@/components/app-rail/app-rail-order";
import { resetAppRailOrderForTests } from "@/components/app-rail/useAppRailOrder";
import { inboxBadgeOf } from "@/components/inbox-unified/inbox-badge";
import { InboxSourcesContext, type InboxSourcesValue } from "@/components/inbox-unified/inbox-sources-context";
import NavMenu from "@/components/nav/NavMenu";
import { MAIN_NAV } from "@/components/nav/nav-tree";
import Sidebar from "@/components/sidebar/Sidebar";
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { showSidebarLayout } from "@/lib/sidebar-layout";
import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";

function Probe() {
  const location = useLocation();
  const { hidden, peeking, overrideHidden } = useSidebarCollapse();
  return (
    <output data-testid="probe">
      {location.pathname}{location.search}|{overrideHidden ? "override" : hidden ? "hidden" : "pinned"}|{peeking ? "peek" : "rest"}
    </output>
  );
}

/** Hooks a test can drive the context and the route with, as the peek controller, the preview and a page do. */
function Controls() {
  const { setPeeking, requestHide, setPreviewActive } = useSidebarCollapse();
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => setPeeking(true)}>start peek</button>
      <button type="button" onClick={() => requestHide()}>wide preview</button>
      <button type="button" onClick={() => setPreviewActive(true)}>preview on</button>
      <button type="button" onClick={() => setPreviewActive(false)}>preview off</button>
      <button type="button" onClick={() => navigate("/jobs/job-7")}>open a job</button>
      <button type="button" onClick={() => navigate("/dashboard")}>leave the job</button>
    </>
  );
}

/** The icon's holder: 10px down, moved by transform so a change of header band slides it (private-repo/1p/plans/panels/ B7). */
const TOGGLE_HOLDER = "absolute left-3 top-0 z-50 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none";

function Harness({
  path = "/",
  presentation,
  railEntries,
}: {
  path?: string;
  presentation?: "desktop" | "drawer";
  railEntries?: SavedRailEntry[];
}) {
  const tree = (
    <MemoryRouter initialEntries={[path]}>
      <SidebarCollapseProvider>
        <div className="relative">
          <Sidebar presentation={presentation} />
        </div>
        <Controls />
        <Probe />
      </SidebarCollapseProvider>
    </MemoryRouter>
  );
  if (!railEntries) return tree;
  const gateway = {
    status: "connected",
    error: null,
    features: { methods: ["apps.rail.get", "apps.rail.update"], events: [] },
    onStatus: () => () => {},
    on: () => () => {},
    request: async (method: string) => (method === "apps.rail.get" ? { ok: true, payload: { entries: railEntries } } : { ok: false }),
  };
  return <GatewayContext.Provider value={gateway as unknown as GatewayClient}>{tree}</GatewayContext.Provider>;
}

const aside = () => document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
const state = () => screen.getByTestId("probe").textContent;

beforeEach(() => {
  localStorage.clear();
  showSidebarLayout("ribbon");
  writeSidebarProjectScope("project");
  resetAppRailOrderForTests();
  trash.count = 0;
  chatList.mounts = 0;
  scope.value = scope.concrete();
  for (const name of ["ResizeObserver", "IntersectionObserver", "MutationObserver"]) {
    vi.stubGlobal(name, class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    });
  }
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
afterEach(() => {
  showSidebarLayout("ribbon");
  cleanup();
});

const rail = () => document.querySelector<HTMLElement>("[data-app-rail]")!;
const entries = () => [...rail().querySelectorAll("[data-app-rail-entry]")].map((place) => place.querySelector("a, button")!.getAttribute("aria-label"));
const personCard = () => within(rail()).getByRole("button", { name: "Ada, account" });

describe("the title row", () => {
  it("on desktop with the ribbon omits the project selector above the chat list and puts New chat in the search row", () => {
    render(<Harness />);
    expect(aside().querySelector("[data-sidebar-title-row]")).toBeNull();
    expect(screen.queryByLabelText(/^Choose project/)).toBeNull();
    expect(screen.queryByText("Acme")).toBeNull();
    const searchRow = aside().querySelector<HTMLElement>("[data-sidebar-search-row]")!;
    expect(searchRow).not.toBeNull();
    expect(within(searchRow).getByRole("link", { name: "New chat" })).toBeInTheDocument();
    const holder = document.querySelector<HTMLElement>("[data-sidebar-toggle-holder]")!;
    expect(holder.className).toBe(TOGGLE_HOLDER);
    expect(searchRow.contains(holder)).toBe(false);
    expect(within(aside()).queryByRole("button", { name: "Search" })).toBeNull();
  });

  it("keeps the site's name as text in Compact Sidebar where Projects is off (ruling 20)", () => {
    showSidebarLayout("compact");
    scope.value = { ...scope.concrete(), enabled: false };
    render(<Harness />);
    const row = screen.getByText("Acme").closest("[data-sidebar-title-row]")!;
    expect(screen.getByText("Acme").className).toContain("text-[15px] font-semibold");
    expect(row.querySelector("img")).toBeNull();
    expect(screen.queryByLabelText(/^Choose project/)).toBeNull();
  });

  it("keeps its height in Compact Sidebar while projects load, so the column does not jump", () => {
    showSidebarLayout("compact");
    scope.value = { ...scope.concrete(), ready: false };
    render(<Harness />);
    const row = aside().querySelector("[data-sidebar-title-row]")!;
    expect(row).not.toBeNull();
    expect(row.className).toContain("h-12");
    expect(screen.queryByText("Acme")).toBeNull();
  });

  it("in the drawer puts the logo and project entry on the rail, drops the selector row, and leaves New chat to the bottom bar", () => {
    render(<Harness presentation="drawer" />);
    expect(rail().querySelector('[data-app-rail-logo="mark"]')).not.toBeNull();
    expect(within(rail()).getByRole("button", { name: "Client Launch" })).toBeInTheDocument();
    expect(document.querySelector("[data-sidebar-title-row]")).toBeNull();
    expect(aside().querySelector("[data-sidebar-below-project]")?.className).toContain("pt-12");
    expect(screen.queryByRole("link", { name: /^New chat/ })).toBeNull();
  });

  it("never draws retired Search on the ribbon even when a saved order names it", async () => {
    render(<Harness path="/" presentation="drawer" railEntries={[{ kind: "builtin", ref: "search" }]} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(within(rail()).queryByRole("link", { name: "Search" })).toBeNull();
  });
});

describe("the rail and the list", () => {
  it("has the logo, fixed project entry, pages, Settings and person on the rail, and only the chats in the list", () => {
    render(<Harness />);
    expect(rail().querySelector('[data-app-rail-logo="mark"]')).not.toBeNull();
    expect(entries()).toEqual(["Client Launch", "Chats", "Inbox", "Dashboard", "Settings"]);
    expect(personCard()).toBeInTheDocument();
    expect(rail().compareDocumentPosition(aside())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(aside().contains(screen.getByTestId("chat-list"))).toBe(true);
    for (const name of ["Inbox", "Dashboard", "Manage"]) expect(within(aside()).queryByText(name), name).toBeNull();
  });

  it.each(["desktop", "drawer"] as const)("gives the rail's Inbox the badge of the corner's icon, not the number that waits: %s", (presentation) => {
    const inbox = { needsYouCount: 3, badge: inboxBadgeOf([{ unread: true }, {}, {}]) } as InboxSourcesValue;
    render(
      <InboxSourcesContext.Provider value={inbox}>
        <Harness presentation={presentation} />
      </InboxSourcesContext.Provider>,
    );
    const entry = within(rail()).getByRole("link", { name: "Inbox, 1 unread, 3 waiting for you" });
    expect(entry.querySelector("[data-app-rail-count]")).toHaveTextContent(/^1$/);
  });

  it("marks the page the person is on, lights the project on Manage and Settings subpages, and shows no list there", () => {
    for (const [path, current] of [["/", "Chats"], ["/inbox", "Inbox"], ["/dashboard", "Dashboard"]]) {
      render(<Harness path={path} />);
      expect(rail().querySelector('[aria-current="page"]'), path).toHaveAttribute("aria-label", current);
      expect(aside(), path).toHaveAttribute("data-sidebar-state", path === "/" ? "pinned" : "hidden");
      cleanup();
    }
    for (const path of ["/jobs", "/cron/abc", "/manage/memories"]) {
      render(<Harness path={path} />);
      expect(rail().querySelector('[aria-current="page"]'), path).toBeNull();
      expect(rail().querySelector("[data-app-rail-chosen]"), path).toHaveAttribute("aria-label", "Client Launch");
      expect(aside(), path).toHaveAttribute("data-sidebar-state", "hidden");
      cleanup();
    }
  });

  it("keeps the chat list mounted on the way to a page without it and back, and the person's choice unwritten", () => {
    render(<Harness />);
    const list = screen.getByTestId("chat-list");
    fireEvent.click(within(rail()).getByRole("link", { name: "Inbox" }));
    expect(state()).toContain("/inbox|pinned|");
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    fireEvent.click(within(rail()).getByRole("link", { name: "Chats" }));
    expect(state()).toContain("/|pinned|");
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(screen.getByTestId("chat-list")).toBe(list);
    expect(chatList.mounts).toBe(1);
  });

  it("leaves a hidden list hidden when a page is opened from the rail", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "start peek" }));
    fireEvent.click(within(rail()).getByRole("link", { name: "Inbox" }));
    expect(state()).toContain("/inbox|hidden|rest");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("1");
  });
});

describe("the one icon and the aside", () => {
  it("hides and pins from the same spot, keeping the chat list mounted (rulings 14, 19, B29)", () => {
    render(<Harness />);
    const icon = screen.getByRole("button", { name: "Hide sidebar" });
    expect(icon.parentElement!.className).toBe(TOGGLE_HOLDER);
    // Not on the button: its `.shell-backed` rule sets position: relative,
    // which beats `absolute` there and puts the icon in the row's flow.
    expect(icon.className).not.toMatch(/(^|\s)(absolute|left-3|top-2\.5)(\s|$)/);
    expect(icon).toHaveAttribute("aria-expanded", "true");
    const list = screen.getByTestId("chat-list");
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(aside().className).toContain("relative z-20");
    expect(aside().querySelector(".cursor-col-resize")).not.toBeNull();
    // The seam is a window splitter the keyboard reaches, not a mouse-only strip.
    const seam = aside().querySelector<HTMLElement>("[data-sidebar-resize-seam]")!;
    expect(seam).toHaveAttribute("role", "separator");
    expect(seam).toHaveAttribute("aria-label", "Resize the sidebar");
    expect(seam).toHaveAttribute("tabindex", "0");
    expect(seam).toHaveAttribute("aria-valuenow", "320");
    expect(aside().style.width).toBe("320px");

    fireEvent.click(icon);
    expect(state()).toContain("|hidden|rest");
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBe(icon);
    expect(icon.parentElement!.className).toBe(TOGGLE_HOLDER);
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    for (const cls of ["absolute", "left-0", "top-0", "bottom-0", "z-40", "-translate-x-full", "transition-transform", "[transition-duration:160ms]"]) {
      expect(aside().className, cls).toContain(cls);
    }
    expect(aside().className).not.toContain("shadow-floating");
    // Out of the page and out of the tab order, still mounted, same width.
    expect(aside()).toHaveAttribute("aria-hidden", "true");
    expect(aside()).toHaveAttribute("inert");
    expect(aside().style.width).toBe("320px");
    expect(aside().querySelector(".cursor-col-resize")).toBeNull();
    expect(screen.getByTestId("chat-list")).toBe(list);
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("1");

    fireEvent.click(icon);
    expect(state()).toContain("|pinned|rest");
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(aside()).not.toHaveAttribute("aria-hidden");
    expect(aside()).not.toHaveAttribute("inert");
    expect(screen.getByTestId("chat-list")).toBe(list);
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  it("mounts the chat list once, through hide, peek and pin (B29)", () => {
    render(<Harness />);
    const list = screen.getByTestId("chat-list");
    expect(chatList.mounts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    fireEvent.click(screen.getByRole("button", { name: "start peek" }));
    expect(state()).toContain("|hidden|peek");
    expect(screen.getByTestId("chat-list")).toBe(list);

    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(state()).toContain("|pinned|rest");
    expect(screen.getByTestId("chat-list")).toBe(list);
    expect(chatList.mounts).toBe(1);
  });

  it("labels the icon for what a press does in each state, with aria-expanded for the sidebar", () => {
    render(<Harness />);
    const icon = screen.getByRole("button", { name: "Hide sidebar" });
    expect(icon).toHaveAttribute("title", "Hide sidebar");
    expect(icon).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(icon);
    expect(icon).toHaveAttribute("aria-label", "Show sidebar");
    expect(icon).toHaveAttribute("title", "Show sidebar");
    expect(icon).toHaveAttribute("aria-expanded", "false");

    // A peek is not the sidebar shown: pressing the icon pins it (ruling 15).
    fireEvent.click(screen.getByRole("button", { name: "start peek" }));
    expect(state()).toContain("|hidden|peek");
    expect(icon).toHaveAttribute("aria-label", "Show sidebar");
    expect(icon).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(icon);
    expect(state()).toContain("|pinned|rest");
    expect(icon).toHaveAttribute("aria-label", "Hide sidebar");
    expect(icon).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
    expect(icon).toHaveAttribute("aria-label", "Show sidebar");
    expect(icon).toHaveAttribute("aria-expanded", "false");
  });

  it("peeks over the page on the floating tier, and a press inside pins it (rulings 15 to 17)", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    fireEvent.click(screen.getByRole("button", { name: "start peek" }));
    expect(state()).toContain("|hidden|peek");
    expect(aside()).toHaveAttribute("data-sidebar-state", "peek");
    expect(aside().className).toContain("translate-x-0 shadow-floating");
    expect(aside().className).not.toContain("-translate-x-full");
    expect(aside()).not.toHaveAttribute("aria-hidden");
    expect(aside()).not.toHaveAttribute("inert");

    fireEvent.click(screen.getByRole("link", { name: "New chat" }));
    expect(state()).toContain("|pinned|rest");
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
  });

  it("starts hidden when the browser remembers it so (B8)", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(<Harness />);
    expect(state()).toContain("|hidden|rest");
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(screen.getByRole("button", { name: "Show sidebar" })).toHaveAttribute("aria-expanded", "false");
    // A stale or foreign value reads as shown.
    cleanup();
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "yes");
    render(<Harness />);
    expect(state()).toContain("|pinned|rest");
  });

  it("has no list on a job's own page, where the icon is not shown, and never writes that as the choice (B9)", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open a job" }));
    expect(state()).toContain("/jobs/job-7|hidden|rest");
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(screen.queryByRole("button", { name: "Show sidebar" })).toBeNull();
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "leave the job" }));
    expect(state()).toContain("/dashboard|pinned|rest");
  });

  it("only floats while tabs hold its room, whatever the operator's setting (private-repo/1p/plans/panels/)", () => {
    // Tabs (a wide preview, B10) hide the sidebar; it stays mounted, off the
    // left edge, and the icon floats it over the page, never pinning. A second
    // click is ignored: the pointer resting there keeps it floating, and closing
    // it under the pointer made it flick shut and float back (operator, 2026-10-13).
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
    expect(state()).toContain("|override|");
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    const icon = screen.getByRole("button", { name: "Show sidebar" });
    expect(icon.parentElement!.className).toBe(TOGGLE_HOLDER);
    fireEvent.click(icon, { detail: 1 });
    expect(state()).toContain("|override|peek");
    expect(aside()).toHaveAttribute("data-sidebar-state", "peek");
    fireEvent.click(icon, { detail: 1 });
    expect(state()).toContain("|override|peek");
    expect(aside()).toHaveAttribute("data-sidebar-state", "peek");
  });

  it("centres its icon on the tabs' header band while tabs are open, as the corner does (--shell-bell-top)", () => {
    // A chat with tabs open has the pages' 43px header band, not the 52px
    // lane: the icon slides up to centre on it, and back once they close.
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
    const icon = screen.getByRole("button", { name: "Show sidebar" });
    expect(icon.parentElement!.className).toBe(TOGGLE_HOLDER);
    fireEvent.click(screen.getByRole("button", { name: "preview on" }));
    expect(icon.parentElement!.className).toBe(`${TOGGLE_HOLDER} md:translate-y-[var(--shell-bell-top)]`);
    fireEvent.click(screen.getByRole("button", { name: "preview off" }));
    expect(icon.parentElement!.className).toBe(TOGGLE_HOLDER);
  });

  it("centres its icon on the tabs' header band in a wider window while the list isn't floating, and returns to the 52px row while it floats", () => {
    const width = window.innerWidth;
    window.innerWidth = 1600;
    try {
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
      fireEvent.click(screen.getByRole("button", { name: "preview on" }));
      expect(document.querySelector("[data-sidebar-toggle-holder]")!.className).toBe(
        `${TOGGLE_HOLDER} md:translate-y-[var(--shell-bell-top)]`,
      );
      fireEvent.click(screen.getByRole("button", { name: "start peek" }));
      expect(document.querySelector("[data-sidebar-toggle-holder]")!.className).toBe(TOGGLE_HOLDER);
    } finally {
      window.innerWidth = width;
    }
  });

  it("lets the keyboard put the floating sidebar away: Escape closes it and gives the focus back to the icon (2026-10-13 audit)", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
    const icon = screen.getByRole("button", { name: "Show sidebar" });
    fireEvent.click(icon, { detail: 0 });
    expect(state()).toContain("|override|peek");
    act(() => icon.focus());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(state()).toContain("|override|rest");
    expect(document.activeElement).toBe(icon);
  });

  it("never pins from a press inside the floating sidebar while tabs are open, nor writes the persisted choice", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "preview on" }));
    fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(state()).toContain("|override|peek");
    // An ordinary press inside the peek: it stays floating, never pinned.
    fireEvent.click(aside());
    expect(state()).toContain("|override|");
    expect(state()).not.toContain("|pinned|");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  it("leaves a sidebar the operator hid theirs to pin during a preview", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "preview on" }));
    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(state()).toContain("|pinned|");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  describe("a menu opened from inside a peek", () => {
    // Shell audit: the account menu opened on pointerdown and blocked pointer
    // events on body, so the aside's click pin never ran; a right-click raises
    // no click. The peek then closed under the open menu.
    class TestPointerEvent extends MouseEvent {
      readonly pointerId = 1;
      readonly pointerType: string;
      constructor(type: string, props: PointerEventInit = {}) {
        super(type, props);
        this.pointerType = props.pointerType ?? "mouse";
      }
    }
    let savedPointerEvent: typeof window.PointerEvent | undefined;
    beforeEach(() => {
      savedPointerEvent = window.PointerEvent;
      window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
    });
    afterEach(() => {
      window.PointerEvent = savedPointerEvent as typeof PointerEvent;
    });

    function peek() {
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
      fireEvent.click(screen.getByRole("button", { name: "start peek" }));
      expect(state()).toContain("|hidden|peek");
    }

    it("is not pinned by the person's card, which stands on the rail: the panel opens and the list stays the person's to pin", async () => {
      peek();
      const card = personCard();
      expect(card).toHaveAttribute("aria-haspopup", "dialog");
      fireEvent.pointerDown(card, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(card);
      expect(await screen.findByRole("dialog", { name: "Your account" })).toBeInTheDocument();
      expect(state()).toContain("|hidden|");
      expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("1");
    });

    it("keeps the floating sidebar open while tabs are open when Escape closes the account panel; the next Escape puts it away", async () => {
      render(<Harness />);
      // In a narrow window the rail floats out with the list, his card on it.
      fireEvent.click(screen.getByRole("button", { name: "preview on" }));
      fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
      fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
      expect(state()).toContain("|override|peek");
      // The press holds the float (it never pins while tabs are open), and the click opens the panel.
      const card = personCard();
      fireEvent.pointerDown(card, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(card);
      const panel = await screen.findByRole("dialog", { name: "Your account" });
      expect(panel.contains(document.activeElement)).toBe(true);

      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(state()).toContain("|override|peek");
      expect(aside()).toHaveAttribute("data-sidebar-state", "peek");
      await waitFor(() => expect(document.activeElement).toBe(card));

      // With the panel closed, Escape is the floating sidebar's again: it goes, and the focus is back on its icon.
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(state()).toContain("|override|rest");
      expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
      expect(document.activeElement).toBe(document.querySelector("[data-sidebar-toggle]"));
    });

    it("pins it on a right-click inside it", () => {
      peek();
      fireEvent.contextMenu(screen.getByRole("link", { name: "New chat" }));
      expect(state()).toContain("|pinned|rest");
    });
  });

  it("has no Admin row, no gear and no edge tab (rulings 13 and 14)", () => {
    const { container } = render(<Harness />);
    expect(screen.queryByRole("button", { name: "Admin" })).toBeNull();
    expect(screen.queryByRole("button", { name: /collapse sidebar|expand sidebar/i })).toBeNull();
    expect(container.querySelector('a[href="/admin"]')).toBeNull();
    expect(aside().className).not.toContain("w-[54px]");
  });
});

describe("the menu's rows (NavMenu)", () => {
  it("keeps the Admin menu's rows by default: the column's shape is opt-in", () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <NavMenu tree={MAIN_NAV} pathname="/dashboard" onToggle={() => undefined} onNavigate={() => undefined} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Dashboard" }).className).toContain("px-2.5 py-1.5");
    expect(screen.getByRole("link", { name: "Dashboard" }).className).not.toContain("h-[34px]");
    unmount();
    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <NavMenu tree={MAIN_NAV} pathname="/dashboard" onToggle={() => undefined} onNavigate={() => undefined} shape="row" />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Dashboard" }).className).toContain("h-[34px]");
  });
});

describe("the project row (Compact Sidebar)", () => {
  beforeEach(() => {
    showSidebarLayout("compact");
  });

  it("is the avatar as the Dashboard button, the name with its line, and the picker below the row", async () => {
    render(<Harness />);
    const dashboard = screen.getByLabelText("Open Client Launch dashboard");
    const avatar = dashboard.querySelector("[data-project-panel-avatar]")!;
    expect(avatar.className).toContain("h-[26px] w-[26px]");
    expect(avatar.className).toContain("rounded-full");
    expect(avatar.className).toContain("bg-primary");
    const trigger = screen.getByLabelText("Choose project. Current project: Client Launch");
    expect(trigger).toHaveTextContent("Client Launch");
    // The rail has the project's name as well.
    expect(within(trigger).getByText("Client Launch").className).toContain("text-sm font-medium");
    expect(screen.getByText("Launch plan").className).toContain("text-[11px]");
    expect(trigger.className).not.toContain("topbar");
    expect(trigger.className).not.toContain("bg-primary");
    const row = trigger.closest("[data-sidebar-title-row]")!;

    // On the desktop column the picker opens in place, between the row and
    // the chats, as the agent list opens under its switcher.
    fireEvent.click(trigger);
    const option = await screen.findByRole("option", { name: "All projects" });
    const panel = option.closest("[data-testid='project-picker-inline']")!;
    expect(panel).not.toBeNull();
    expect(option.closest("[data-header-popover]")).toBeNull();
    // It opens below the title row, never inside its 48px.
    expect(row.contains(panel)).toBe(false);
    expect(row.compareDocumentPosition(panel)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // It fills the column: the chat list steps aside, hidden but still
    // mounted (B29), and comes back when it closes. The rail stays.
    const below = document.querySelector("[data-sidebar-below-project]")!;
    expect(panel.compareDocumentPosition(below)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(below).toHaveClass("hidden");
    expect(below).toContainElement(screen.getByTestId("chat-list"));
    fireEvent.click(trigger);
    expect(below).toHaveClass("contents");
    expect(below).not.toHaveClass("hidden");

    fireEvent.click(dashboard);
    expect(state()).toContain("/dashboard|");
  });

  it("closes the picker on a press outside it, and the chats come back", async () => {
    render(<Harness />);
    const trigger = screen.getByLabelText("Choose project. Current project: Client Launch");
    const below = document.querySelector("[data-sidebar-below-project]")!;
    fireEvent.click(trigger);
    const panel = (await screen.findByRole("option", { name: "All projects" })).closest("[data-testid='project-picker-inline']")!;
    expect(below).toHaveClass("hidden");

    // A press inside the picker keeps it.
    fireEvent.pointerDown(panel);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    // One on the page beside the sidebar closes it.
    fireEvent.pointerDown(screen.getByTestId("probe"));
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("project-picker-inline")).toBeNull();
    expect(below).toHaveClass("contents");
  });

  it("opens and closes in the same render as the rows it hides, so no frame draws the picker above the chats", async () => {
    // Every commit the browser could paint: the picker and the rows below it
    // (the chat list) must never both be drawn
    // (the picker squeezed above the chats) nor both be gone (an empty column).
    const commits: string[] = [];
    const onCommit = () => {
      const picker = document.getElementById("project-picker-inline") ? "picker" : "no picker";
      const rows = document.querySelector("[data-sidebar-below-project]")?.classList.contains("hidden") ? "rows hidden" : "rows drawn";
      commits.push(`${picker}, ${rows}`);
    };
    render(
      <Profiler id="shell" onRender={onCommit}>
        <Harness />
      </Profiler>,
    );
    fireEvent.click(screen.getByLabelText("Choose project. Current project: Client Launch"));
    await screen.findByRole("option", { name: "All projects" });
    expect(commits).toContain("picker, rows hidden");

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(await screen.findByRole("dialog", { name: "Create Project" })).toBeInTheDocument();
    expect(commits.at(-1)).toBe("no picker, rows drawn");
    expect(commits).not.toContain("picker, rows drawn");
    expect(commits).not.toContain("no picker, rows hidden");
  });

  it("reads red under All projects, with no line", () => {
    scope.value = { ...scope.concrete(), allProjects: true, selectedProject: null };
    render(<Harness />);
    const dashboard = screen.getByLabelText("Open All projects dashboard");
    expect(dashboard.querySelector("[data-project-panel-avatar]")!.className).toContain("bg-red-700");
    expect(screen.getByText("All projects").className).toContain("text-destructive");
    expect(screen.queryByText("Launch plan")).toBeNull();
  });
});

describe("the rail's foot", () => {
  it("opens the person's own panel in the sidebar's place from the person's entry: who, personal Admin rows, Theme, Help, Log out", async () => {
    render(<Harness />);
    fireEvent.click(personCard());
    const panel = await screen.findByRole("dialog", { name: "Your account" });
    expect(panel).toHaveAttribute("data-sidebar-panel", "account");
    const head = panel.querySelector("[data-account-panel-head]")!;
    expect(head).toHaveTextContent("Ada Example");
    expect(head).toHaveTextContent("Head of AI");
    expect(panel.querySelectorAll("[data-sidebar-panel-row]")).toHaveLength(5);
    expect(within(panel).getByRole("button", { name: "Help" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Log out" })).toBeInTheDocument();

    // A page picked there opens, the panel closes, and focus is back on the entry.
    fireEvent.click(within(panel).getByRole("link", { name: "Resources" }));
    await waitFor(() => expect(state()).toContain("/admin/resources|"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(personCard()));
  });

  it("opens the person's own contact card from the panel's head (operator 2026-11-05)", async () => {
    render(<Harness />);
    fireEvent.click(personCard());
    const panel = await screen.findByRole("dialog", { name: "Your account" });
    fireEvent.click(within(panel).getByRole("link", { name: "Open your contact card" }));
    await waitFor(() => expect(state()).toContain("/manage/contacts?list=list_main&contact=op-card|"));
  });

  it("offers Player One account where people sign in with a Player One account, and only there (operator 2026-11-05)", async () => {
    signIn.mode = "platform";
    const { unmount } = render(<Harness />);
    fireEvent.click(personCard());
    const link = within(await screen.findByRole("dialog")).getByRole("link", { name: /^Player One account/ });
    expect(link).toHaveAttribute("href", "https://dashboard.1p.dev");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    unmount();

    signIn.mode = "password";
    render(<Harness />);
    fireEvent.click(personCard());
    expect(within(await screen.findByRole("dialog")).queryByRole("link", { name: /^Player One account/ })).toBeNull();
    signIn.mode = null;
  });

  it("shows Trash only while it holds something, counted, marked on /trash, and asks before emptying it (B11)", async () => {
    render(<Harness />);
    expect(within(rail()).queryByRole("link", { name: /^Trash/ })).toBeNull();
    cleanup();

    trash.count = 3;
    render(<Harness />);
    const entry = within(rail()).getByRole("link", { name: "Trash, 3 chats" });
    expect(entry).not.toHaveAttribute("aria-current");
    fireEvent.click(entry);
    expect(state()).toContain("/trash|");
    expect(within(rail()).getByRole("link", { name: "Trash, 3 chats" })).toHaveAttribute("aria-current", "page");
    fireEvent.contextMenu(within(rail()).getByRole("link", { name: "Trash, 3 chats" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Empty Trash now" }));
    expect(await screen.findByRole("alertdialog", { name: "Empty Trash now?" })).toHaveTextContent("permanently delete 3 chats");
  });
});

describe("the drawer", () => {
  const drawer = () => document.querySelector<HTMLElement>("aside[data-mobile-sidebar-drawer]")!;
  const below = () => document.querySelector("[data-sidebar-below-project]")!;
  const pressEntry = (name: string) => fireEvent.click(rail().querySelector<HTMLElement>(`[aria-label="${name}"]`)!);

  it("is the rail with logo, project entry and Settings, and beside it the chat list with no project selector above it", () => {
    render(<Harness presentation="drawer" />);
    expect(rail()).toHaveAttribute("data-app-rail", "drawer");
    expect(rail().compareDocumentPosition(drawer())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(rail().querySelector("[data-app-rail-logo]")).not.toBeNull();
    expect(rail().querySelector('[data-app-rail-project] [aria-label="Client Launch"]')).not.toBeNull();
    expect(rail().querySelector('[data-app-rail-settings] [aria-label="Settings"]')).not.toBeNull();
    expect(drawer().querySelector("[data-sidebar-title-row]")).toBeNull();
    expect(below()).toHaveClass("pt-12");
    expect(screen.queryByRole("button", { name: /sidebar/i })).toBeNull();
  });

  it("opens Projects in place of the mounted chat list, keeps the drawer open, and opens Dashboard directly", () => {
    const close = vi.fn();
    render(<MemoryRouter><SidebarCollapseProvider><Sidebar presentation="drawer" onNavigate={close} /><Probe /></SidebarCollapseProvider></MemoryRouter>);
    const list = screen.getByTestId("chat-list");
    pressEntry("Client Launch");
    expect(drawer().querySelector("[data-drawer-projects-panel]")).not.toBeNull();
    expect(below()).toHaveClass("hidden");
    expect(rail().querySelector('[aria-label="Manage"]')).toBeNull();
    pressEntry("Chats");
    expect(drawer().querySelector("[data-drawer-projects-panel]")).toBeNull();
    expect(below()).not.toHaveClass("hidden");
    expect(screen.getByTestId("chat-list")).toBe(list);
    expect(close).not.toHaveBeenCalled();

    pressEntry("Dashboard");
    expect(state()).toContain("/dashboard|");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens Settings as a full-height phone sheet over the drawer with Manage's and Dashboard's pages", async () => {
    const close = vi.fn();
    render(<MemoryRouter initialEntries={["/manage/memories"]}><SidebarCollapseProvider><Sidebar presentation="drawer" onNavigate={close} /><Probe /></SidebarCollapseProvider></MemoryRouter>);
    pressEntry("Settings");
    const sheet = await screen.findByRole("dialog", { name: "Settings" });
    expect(sheet).toHaveAttribute("data-phone-panel-sheet", "settings");
    expect(within(sheet).getByRole("link", { name: "Memories" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(sheet).getByRole("link", { name: "Jobs" }));
    expect(state()).toContain("/jobs|");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("never reads or writes the hidden choice", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(<Harness presentation="drawer" />);
    expect(drawer()).not.toHaveAttribute("aria-hidden");
    expect(drawer()).not.toHaveAttribute("inert");
    expect(drawer().className).not.toContain("translate");
  });
});

describe("New chat", () => {
  it("blanks the chat on screen at the press, before the new page is drawn", async () => {
    const transcript = document.createElement("div");
    transcript.setAttribute("data-chat-transcript-region", "");
    document.body.append(transcript);
    try {
      render(<Harness path="/chat/agent/main/aa/one" />);
      fireEvent.click(screen.getByRole("link", { name: "New chat" }));
      expect(document.documentElement.dataset.sidebarChatNavigationPending).toBe("true");
      await waitFor(() => expect(state()).toMatch(/^\/\|/));
    } finally {
      transcript.remove();
    }
  });

  it("under All projects opens the project chooser in the page", async () => {
    scope.value = { ...scope.concrete(), allProjects: true, selectedProject: null, scopeProjectId: undefined };
    render(<Harness />);
    const newChat = screen.getByRole("link", { name: "New chat" });
    expect(newChat).toHaveAttribute("href", "/new-chat");
    fireEvent.click(newChat);
    await waitFor(() => expect(state()).toContain("/new-chat|"));
  });

  it("with a project chosen is a blank chat at /", async () => {
    render(<Harness path="/new-chat" />);
    const newChat = screen.getByRole("link", { name: "New chat" });
    expect(newChat).toHaveAttribute("href", "/");
    fireEvent.click(newChat);
    await waitFor(() => expect(state()).toMatch(/^\/\|/));
  });
});

describe("Compact Sidebar (desktop)", () => {
  beforeEach(() => {
    showSidebarLayout("compact");
  });

  it("renders a single column with no app rail, title row clearing the toggle icon, pinned New chat, menu above chats, and user card at the foot", async () => {
    trash.count = 3;
    render(<Harness />);
    expect(document.querySelector("[data-app-rail]")).toBeNull();
    expect(document.querySelector("[data-shell-rail-place]")).toBeNull();

    const row = aside().querySelector<HTMLElement>("[data-sidebar-title-row]")!;
    expect(row.className).toContain("pl-[46px]");
    expect(within(row).queryByRole("link", { name: "New chat" })).toBeNull();

    const newChatRow = aside().querySelector<HTMLElement>("[data-sidebar-new-chat-row]")!;
    expect(within(newChatRow).getByRole("link", { name: "New chat" })).toBeInTheDocument();

    const nav = aside().querySelector<HTMLElement>("[data-sidebar-nav]")!;
    expect(within(nav).getByRole("link", { name: "Inbox" })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "Dashboard" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "Manage" })).toBeInTheDocument();

    const userRow = aside().querySelector<HTMLElement>("[data-sidebar-user-row]")!;
    const card = within(userRow).getByRole("button", { name: /Ada Example/ });
    const settingsBtn = within(userRow).getByRole("button", { name: "Settings" });
    expect(card).toBeInTheDocument();
    expect(settingsBtn).toBeInTheDocument();
    const trashButton = within(userRow).getByRole("button", { name: "Trash, 3 chats" });
    expect(card.compareDocumentPosition(settingsBtn)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(settingsBtn.compareDocumentPosition(trashButton)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const trashBadge = trashButton.querySelector("[data-trash-count-badge]");
    expect(trashBadge).toHaveClass(...COUNT_CIRCLE_FILL.split(" "));
    expect(trashBadge).not.toHaveClass("bg-primary", "text-primary-foreground");

    // Account panel covers Compact Sidebar from its left edge with no rail nub.
    fireEvent.click(card);
    const panel = await screen.findByRole("dialog", { name: "Your account" });
    expect(panel).toHaveAttribute("data-sidebar-panel", "account");
    expect(panel.style.left).toBe("0px");
    expect(panel.querySelector("[data-popup-arrow]")).toBeNull();
  });

  it("hides the user card while chat search holds text and restores it when cleared", () => {
    render(<Harness />);
    const slot = aside().querySelector<HTMLElement>("[data-sidebar-user-card-slot]")!;
    expect(slot).toHaveClass("contents");
    fireEvent.click(screen.getByTestId("mock-search-open"));
    expect(slot).toHaveClass("hidden");
    fireEvent.click(screen.getByTestId("mock-search-close"));
    expect(slot).toHaveClass("contents");
  });

  it("stays pinned on non-chat pages and supports hiding, floating, tabs override, and job auto-hide", () => {
    render(<Harness path="/dashboard" />);
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(chatList.mounts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    fireEvent.click(screen.getByRole("button", { name: "start peek" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "peek");
    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");

    fireEvent.click(screen.getByRole("button", { name: "open a job" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    fireEvent.click(screen.getByRole("button", { name: "leave the job" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");

    fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
    fireEvent.click(screen.getByRole("button", { name: "preview on" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(chatList.mounts).toBe(1);
  });
});

describe("Compact Sidebar (drawer)", () => {
  beforeEach(() => {
    showSidebarLayout("compact");
  });

  it("renders a single-column drawer with no rail, Search button in the title row, no New chat row, accordion menu, and phone user card + Trash", async () => {
    trash.count = 2;
    const close = vi.fn();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <SidebarCollapseProvider>
          <Sidebar presentation="drawer" onNavigate={close} />
          <Probe />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-app-rail]")).toBeNull();
    const drawerEl = document.querySelector<HTMLElement>("aside[data-mobile-sidebar-drawer]")!;
    expect(drawerEl).not.toBeNull();

    // Title row clears the drawer close button and carries the Search launcher; no New chat row in drawer.
    const row = drawerEl.querySelector<HTMLElement>("[data-sidebar-title-row]")!;
    expect(row.className).toContain("pl-3.5 pr-14");
    const searchBtn = within(row).getByRole("button", { name: "Search" });
    expect(searchBtn).toHaveAttribute("data-sidebar-touch-target");
    expect(within(drawerEl).queryByRole("link", { name: /^New chat/ })).toBeNull();

    // Accordion menu expands inline and navigates.
    const nav = drawerEl.querySelector<HTMLElement>("[data-sidebar-nav]")!;
    fireEvent.click(within(nav).getByRole("button", { name: "Manage" }));
    expect(within(nav).getByRole("link", { name: "Agents" })).toBeInTheDocument();

    // Foot holds the person's card, a 44px Settings cog and a 44px Trash target; both panels open as phone sheets.
    const userRow = drawerEl.querySelector<HTMLElement>("[data-sidebar-user-row]")!;
    const settingsBtn = within(userRow).getByRole("button", { name: "Settings" });
    expect(settingsBtn.className).toContain("min-h-11");
    const trashBtn = within(userRow).getByRole("button", { name: "Trash, 2 chats" });
    expect(trashBtn.className).toContain("min-h-11");
    fireEvent.click(within(userRow).getByRole("button", { name: /Ada Example/ }));
    const panel = await screen.findByRole("dialog", { name: "Your account" });
    expect(panel).toHaveAttribute("data-phone-panel-sheet", "account");
    expect(panel).toHaveAttribute("data-presentation", "phone");
    fireEvent.keyDown(panel, { key: "Escape" });

    // Clicking Search from a chat routes to /search?scope=sessions and closes the drawer.
    fireEvent.click(searchBtn);
    expect(state()).toContain("/search?scope=sessions|");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens Search to /search from non-chat routes and starts with the current route's section open without writing desktop persistence", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    const close = vi.fn();
    render(
      <MemoryRouter initialEntries={["/manage/memories"]}>
        <SidebarCollapseProvider>
          <Sidebar presentation="drawer" onNavigate={close} />
          <Probe />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );

    const drawerEl = document.querySelector<HTMLElement>("aside[data-mobile-sidebar-drawer]")!;
    expect(within(drawerEl).getByRole("link", { name: "Memories" })).toHaveAttribute("aria-current", "page");
    expect(localStorage.getItem("aa:openMenu")).toBeNull();

    fireEvent.click(within(drawerEl).getByRole("button", { name: "Search" }));
    expect(state()).toContain("/search|");
    expect(state()).not.toContain("scope=sessions");
    expect(close).toHaveBeenCalledTimes(1);
  });
});
