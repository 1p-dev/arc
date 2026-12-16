/** @vitest-environment jsdom */

import { Profiler, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The shell's sidebar as the single column (private-repo/1p/plans/ui-shell/ rulings 12 to
 * 14, 19 and 20, B8 to B11, B13, B15, B29, B32, B34): the title row, the
 * project row, the nav as the mock's rows, the person's card with its account
 * menu and Trash, the one icon at the top left with its labels per state, the
 * aside that stays mounted while it hides and peeks, the hidden choice under
 * aa:sidebarHidden, a job page's own say over it, and the drawer as the same
 * column. The chat list is a stub with a mount counter: the frame mounts it
 * once and never again, and it has tests of its own.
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
  useSession: () => ({ resetChat: vi.fn(), selectedAgentId: "main" }),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => scope.value }));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: [] }, loading: false }),
}));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgentsState: (agents: unknown[]) => ({ agents, ready: true }),
}));
vi.mock("@/hooks/useChatTrashCount", () => ({ useChatTrashCount: () => trash.count }));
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
    SidebarRecentChats: ({ topContent, onSearchOpenChange }: { topContent?: ReactNode; onSearchOpenChange?: (open: boolean) => void }) => {
      useEffect(() => {
        chatList.mounts += 1;
      }, []);
      // The chat search lives in the list (its own tests); here it is the event it raises.
      return (
        <div data-testid="chat-list" data-sidebar-chat-list>
          {topContent}
          <button type="button" onClick={() => onSearchOpenChange?.(true)}>type in the chat search</button>
          <button type="button" onClick={() => onSearchOpenChange?.(false)}>empty the chat search</button>
        </div>
      );
    },
  };
});

import NavMenu from "@/components/nav/NavMenu";
import { MAIN_NAV } from "@/components/nav/nav-tree";
import Sidebar from "@/components/sidebar/Sidebar";
import { setPanelsOpen } from "@/lib/panels-open-store";
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";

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
      <button type="button" onClick={() => navigate("/jobs/job-7")}>open a job</button>
      <button type="button" onClick={() => navigate("/dashboard")}>leave the job</button>
    </>
  );
}

/** The icon's holder: 10px down, moved by transform so a change of header band slides it (private-repo/1p/plans/panels/ B7). */
const TOGGLE_HOLDER = "absolute left-3 top-0 z-50 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none";

function Harness({ path = "/dashboard", presentation }: { path?: string; presentation?: "desktop" | "drawer" }) {
  return (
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
}

const aside = () => document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
const state = () => screen.getByTestId("probe").textContent;

beforeEach(() => {
  localStorage.clear();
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
afterEach(cleanup);

describe("the title row", () => {
  it("is the project selector, right of the untouched sidebar icon, with no wordmark and no search on the desktop (B75)", () => {
    render(<Harness />);
    const trigger = screen.getByLabelText("Choose project. Current project: Client Launch");
    const row = trigger.closest("[data-sidebar-title-row]")!;
    expect(row).not.toBeNull();
    expect(row.className).toContain("h-12");
    expect(row.className).toContain("pl-[46px]");
    expect(within(row as HTMLElement).getByLabelText("Open Client Launch dashboard")).toBeInTheDocument();
    // The icon stays where it was, outside the row (ruling 19).
    const holder = document.querySelector<HTMLElement>("[data-sidebar-toggle-holder]")!;
    expect(holder.className).toBe(TOGGLE_HOLDER);
    expect(row.contains(holder)).toBe(false);
    // The wordmark gave way to the selector, and search moved to the status corner.
    expect(screen.queryByText("Acme")).toBeNull();
    expect(within(aside()).queryByRole("button", { name: "Search" })).toBeNull();
  });

  it("keeps the site's name as text where Projects is off (ruling 20)", () => {
    scope.value = { ...scope.concrete(), enabled: false };
    render(<Harness />);
    const row = screen.getByText("Acme").closest("[data-sidebar-title-row]")!;
    expect(row.className).toContain("pl-[46px]");
    expect(screen.getByText("Acme").className).toContain("text-[15px] font-semibold");
    expect(row.querySelector("img")).toBeNull();
    expect(screen.queryByLabelText(/^Choose project/)).toBeNull();
  });

  it("keeps its height while projects load, so the column does not jump", () => {
    scope.value = { ...scope.concrete(), ready: false };
    render(<Harness />);
    const row = aside().querySelector("[data-sidebar-title-row]")!;
    expect(row).not.toBeNull();
    expect(row.className).toContain("h-12");
    expect(screen.queryByText("Acme")).toBeNull();
  });

  it("in the drawer keeps the search icon, which opens the chat search from the chat routes and the plain search elsewhere (B6)", () => {
    for (const [from, to] of [
      ["/", "/search?scope=sessions"],
      ["/chat/main", "/search?scope=sessions"],
      ["/dashboard", "/search"],
      ["/manage/memories", "/search"],
    ]) {
      render(<Harness path={from} presentation="drawer" />);
      const search = screen.getByRole("button", { name: "Search" });
      expect(search).toHaveAttribute("title", "Search (Ctrl K)");
      expect(search.closest("[data-sidebar-title-row]")).not.toBeNull();
      fireEvent.click(search);
      expect(state().split("|")[0], from).toBe(to);
      cleanup();
    }
  });
});

describe("the column", () => {
  it("is the title row, the project row, New chat, the chat list with the nav at its top, and the person's row (ruling 12)", () => {
    render(<Harness path="/" />);
    const column = aside();
    const parts = [
      column.querySelector("[data-sidebar-title-row]"),
      screen.getByLabelText("Choose project. Current project: Client Launch"),
      screen.getByRole("link", { name: /^New chat/ }),
      screen.getByTestId("chat-list"),
      // The nav rides inside the list as its top content (one scroller).
      screen.getByRole("link", { name: "Dashboard" }),
      column.querySelector("[data-sidebar-user-row]"),
    ];
    for (const part of parts) {
      expect(part).not.toBeNull();
      expect(column.contains(part)).toBe(true);
    }
    for (let i = 1; i < parts.length; i += 1) {
      // Each part follows the one before it, or sits inside it (the list holds the nav).
      const relation = parts[i - 1]!.compareDocumentPosition(parts[i]!);
      expect(relation & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY), `part ${i}`).not.toBe(0);
    }
    expect(screen.getByTestId("chat-list").contains(screen.getByRole("link", { name: "Dashboard" }))).toBe(true);
    expect(column.querySelector("[data-sidebar-user-row]")!.contains(screen.getByRole("button", { name: /Ada Example/ }))).toBe(true);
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
    expect(seam).toHaveAttribute("aria-valuenow", "272");
    expect(aside().style.width).toBe("272px");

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
    expect(aside().style.width).toBe("272px");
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

    fireEvent.click(screen.getByRole("link", { name: "Dashboard" }));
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

  it("hides on a job's own page and restores the choice on leaving, without writing it (B9)", () => {
    render(<Harness />);
    expect(state()).toContain("/dashboard|pinned|rest");

    fireEvent.click(screen.getByRole("button", { name: "open a job" }));
    expect(state()).toContain("/jobs/job-7|hidden|rest");
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeInTheDocument();
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "leave the job" }));
    expect(state()).toContain("/dashboard|pinned|rest");
    expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
    expect(screen.getByRole("button", { name: "Hide sidebar" })).toBeInTheDocument();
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
    act(() => setPanelsOpen(true));
    expect(icon.parentElement!.className).toBe(`${TOGGLE_HOLDER} md:translate-y-[var(--shell-bell-top)]`);
    act(() => setPanelsOpen(false));
    expect(icon.parentElement!.className).toBe(TOGGLE_HOLDER);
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

    it("pins it when the press on the person's card opens the account panel, and the panel opens", async () => {
      peek();
      const card = screen.getByRole("button", { name: /Ada Example/ });
      // The card is a dialog trigger (aria-haspopup), so its press pins the peek first.
      expect(card).toHaveAttribute("aria-haspopup", "dialog");
      fireEvent.pointerDown(card, { button: 0, ctrlKey: false, pointerType: "mouse" });
      expect(state()).toContain("|pinned|rest");
      expect(aside()).toHaveAttribute("data-sidebar-state", "pinned");
      fireEvent.click(card);
      expect(await screen.findByRole("dialog", { name: "Your account" })).toBeInTheDocument();
    });

    it("keeps the floating sidebar open while tabs are open when Escape closes the account panel; the next Escape puts it away", async () => {
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "preview on" }));
      fireEvent.click(screen.getByRole("button", { name: "wide preview" }));
      fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
      expect(state()).toContain("|override|peek");
      // The press holds the float (it never pins while tabs are open), and the click opens the panel.
      const card = screen.getByRole("button", { name: /Ada Example/ });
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
      fireEvent.contextMenu(screen.getByRole("link", { name: "Dashboard" }));
      expect(state()).toContain("|pinned|rest");
    });
  });

  it("has no Admin row, no gear, no edge tab and no rail (rulings 13 and 14)", () => {
    const { container } = render(<Harness />);
    expect(screen.queryByRole("button", { name: "Admin" })).toBeNull();
    expect(screen.queryByRole("button", { name: /collapse sidebar|expand sidebar/i })).toBeNull();
    expect(container.querySelector('a[href="/admin"]')).toBeNull();
    expect(aside().className).not.toContain("w-[54px]");
    expect(aside().className).not.toContain("border-r");
  });
});

describe("the nav", () => {
  it("renders the mock's rows: 34px with 9px corners, 30px sub-rows indented 26px, muted icons", () => {
    render(<Harness path="/" />);
    const newChat = screen.getByRole("link", { name: /^New chat/ });
    expect(newChat.className).toContain("h-[34px]");
    expect(newChat.className).toContain("rounded-[9px]");
    expect(newChat.className).toContain("bg-sidebar-primary font-medium text-sidebar-primary-foreground");
    expect(newChat.className).not.toContain("rounded-l-full");
    expect(newChat.querySelector("svg")?.getAttribute("class")).toContain("text-muted-foreground");

    const dashboard = screen.getByRole("link", { name: "Dashboard" });
    expect(dashboard.className).toContain("h-[34px]");
    expect(dashboard.className).toContain("rounded-[9px] px-[9px] text-sm");
    expect(dashboard.className).toContain("hover:bg-sidebar-accent");
    expect(dashboard.className).not.toContain("rounded-l-full");
    const icon = dashboard.querySelector("svg")!;
    expect(icon.getAttribute("class")).toContain("h-4 w-4 shrink-0 text-muted-foreground");
    expect(icon).toHaveAttribute("stroke-width", "1.75");
    expect(screen.getByTestId("chat-list").querySelector("[data-sidebar-nav]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    const block = document.querySelector("[data-sidebar-navigation-children]")!;
    expect(block.className).toContain("pl-[26px]");
    expect(block.className).toContain("gap-px");
    const memories = within(block as HTMLElement).getByRole("link", { name: "Memories" });
    expect(memories.className).toContain("h-[30px]");
    expect(memories.className).toContain("text-[13px]");
    expect(memories.className).toContain("rounded-[9px]");
  });

  it("is New chat, Inbox, Dashboard and Manage, in the column's order (ruling 12, B65, the unified Inbox)", () => {
    render(<Harness path="/" />);
    const names = [...aside().querySelectorAll<HTMLElement>("[data-sidebar-navigation-row]")]
      .map((row) => row.textContent?.trim());
    expect(names).toEqual(["New chat", "Inbox", "Dashboard", "Manage"]);
    // New chat is pinned above the scroller; the rest ride inside the chat list.
    expect(screen.getByTestId("chat-list").contains(screen.getByRole("link", { name: /^New chat/ }))).toBe(false);
    expect(screen.getByTestId("chat-list").contains(screen.getByRole("link", { name: "Dashboard" }))).toBe(true);
  });

  it("holds Flows, Jobs, Scheduled and Active Agents under Dashboard, and no Automations or Active anywhere (B65, B70)", () => {
    render(<Harness path="/jobs" />);
    const block = document.querySelector<HTMLElement>("[data-sidebar-navigation-children]")!;
    const children = [...block.querySelectorAll<HTMLElement>("[data-sidebar-navigation-row]")];
    expect(children.map((row) => row.textContent?.trim())).toEqual(["Flows", "Jobs", "Scheduled", "Active Agents"]);
    expect(children.map((row) => row.getAttribute("href"))).toEqual([
      "/manage/flows",
      "/jobs",
      "/cron",
      "/manage/active-agents/by-project",
    ]);
    for (const row of children) expect(row).toHaveAttribute("data-sidebar-navigation-parent-keys", "dashboard");
    expect(aside().textContent).not.toMatch(/Automation/i);
    // Active Agents left Manage. One section is open at a time, so opening
    // Manage closes Dashboard and the only block left is Manage's.
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    const blocks = document.querySelectorAll<HTMLElement>("[data-sidebar-navigation-children]");
    expect(blocks).toHaveLength(1);
    expect([...blocks[0].querySelectorAll<HTMLElement>("[data-sidebar-navigation-row]")].map((row) => row.textContent?.trim()))
      .toEqual(["Agents", "Teams", "Project", "Memories", "Files", "Contacts", "Apps"]);
  });

  it("selects the Dashboard row on its own page, and gives it the section tone on a child's page (B65)", () => {
    render(<Harness path="/dashboard" />);
    const dashboard = screen.getByRole("link", { name: "Dashboard" });
    expect(dashboard.className).toContain("bg-sidebar-primary font-medium text-sidebar-primary-foreground");
    expect(dashboard).toHaveAttribute("data-sidebar-navigation-current", "true");
    // Its own row is not its parent, so a click paints it selected, not sectioned.
    expect(dashboard).not.toHaveAttribute("data-sidebar-navigation-parent-keys");
    expect(dashboard).toHaveAttribute("data-sidebar-navigation-parent-key", "dashboard");
    // The section opens on its own page, with no child selected.
    const block = document.querySelector<HTMLElement>("[data-sidebar-navigation-children]")!;
    expect(block.querySelector('[data-sidebar-navigation-current="true"]')).toBeNull();
    cleanup();

    // /jobs, not a job's own page: that page hides the sidebar (its own say).
    render(<Harness path="/jobs" />);
    const onChild = screen.getByRole("link", { name: "Dashboard" });
    expect(onChild.className).toContain("bg-sidebar-accent font-normal text-sidebar-foreground");
    expect(onChild.className).not.toContain("bg-sidebar-primary");
    expect(onChild).not.toHaveAttribute("data-sidebar-navigation-current");
    const jobs = screen.getByRole("link", { name: "Jobs" });
    expect(jobs).toHaveAttribute("data-sidebar-navigation-current", "true");
    expect(jobs.className).toContain("bg-sidebar-primary font-medium");
  });

  it("keeps the section open on every child's page, detail pages included (B65)", () => {
    for (const [path, current] of [
      ["/manage/flows/runs", "Flows"],
      ["/jobs", "Jobs"],
      ["/cron/abc", "Scheduled"],
      ["/manage/active-agents/by-project", "Active Agents"],
      ["/manage/active-agents/by-project/p1", "Active Agents"],
    ]) {
      render(<Harness path={path} />);
      expect(screen.getByRole("link", { name: "Dashboard" }), path).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("link", { name: current }), path).toHaveAttribute("data-sidebar-navigation-current", "true");
      cleanup();
    }
  });

  // One press (operator, 2026-10-13: "when clicking on dashboard anywhere, it
  // should always go to the dashboard page", "if clicked again while on the
  // page it should contract the menu"): away from its page the row goes there
  // and opens the section; on its page it opens and closes the section.
  it("closes and reopens the Dashboard section from its row on its own page, without navigating", () => {
    render(<Harness path="/dashboard" />);
    const row = screen.getByRole("link", { name: "Dashboard" });
    expect(row).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(row);
    expect(state()).toContain("/dashboard|");
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Jobs" })).toBeNull();
    fireEvent.click(row);
    expect(state()).toContain("/dashboard|");
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "Jobs" })).toBeInTheDocument();
  });

  it("goes to the Dashboard and opens its section from another page", async () => {
    render(<Harness path="/manage/memories" />);
    expect(screen.queryByRole("link", { name: "Jobs" })).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Dashboard" }));
    // The sidebar's navigation runs after its press feedback, so it lands a moment later.
    await waitFor(() => expect(state()).toContain("/dashboard|"));
    expect(screen.getByRole("link", { name: "Jobs" })).toBeInTheDocument();
  });

  it("goes to the Dashboard from a child's page and keeps the section open", async () => {
    render(<Harness path="/jobs" />);
    fireEvent.click(screen.getByRole("link", { name: "Dashboard" }));
    await waitFor(() => expect(state()).toContain("/dashboard|"));
    expect(screen.getByRole("link", { name: "Jobs" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("aria-expanded", "true");
  });

  it("has no separate open-close press on the Dashboard row: the whole row is the link", () => {
    render(<Harness path="/dashboard" />);
    expect(screen.queryByRole("button", { name: /^(Collapse|Expand) Dashboard$/ })).toBeNull();
  });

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

describe("the project row", () => {
  it("is the avatar as the Dashboard button, the name with its line, and the picker below the row", async () => {
    render(<Harness />);
    const dashboard = screen.getByLabelText("Open Client Launch dashboard");
    const avatar = dashboard.querySelector("[data-project-panel-avatar]")!;
    expect(avatar.className).toContain("h-[26px] w-[26px]");
    expect(avatar.className).toContain("rounded-full");
    expect(avatar.className).toContain("bg-primary");
    const trigger = screen.getByLabelText("Choose project. Current project: Client Launch");
    expect(trigger).toHaveTextContent("Client Launch");
    expect(screen.getByText("Client Launch").className).toContain("text-sm font-medium");
    expect(screen.getByText("Launch plan").className).toContain("text-[11px]");
    expect(trigger.className).not.toContain("topbar");
    expect(trigger.className).not.toContain("bg-primary");
    // The selector is the title row now (B75), above New chat, which stands 8px under it.
    const row = trigger.closest("[data-sidebar-title-row]")!;
    expect(row.compareDocumentPosition(screen.getByRole("link", { name: /^New chat/ }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("link", { name: /^New chat/ }).closest("[data-sidebar-new-chat-row]")).toHaveClass("pt-2");

    fireEvent.click(dashboard);
    expect(state()).toContain("/dashboard|");

    // On the desktop column the picker opens in place, between the row and
    // New chat, as the agent list opens under its switcher.
    fireEvent.click(trigger);
    const option = await screen.findByRole("option", { name: "All projects" });
    const panel = option.closest("[data-testid='project-picker-inline']")!;
    expect(panel).not.toBeNull();
    expect(option.closest("[data-header-popover]")).toBeNull();
    // It opens below the title row, never inside its 48px.
    expect(row.contains(panel)).toBe(false);
    expect(row.compareDocumentPosition(panel)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // It fills the column: New chat, the chat list and the person's card
    // step aside, hidden but still mounted (B29; operator 2026-11-15 for the
    // card), and come back when it closes.
    const below = document.querySelector("[data-sidebar-below-project]")!;
    expect(panel.compareDocumentPosition(below)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(below).toHaveClass("hidden");
    expect(below).toContainElement(screen.getByRole("link", { name: /^New chat/, hidden: true }));
    expect(below).toContainElement(screen.getByTestId("chat-list"));
    expect(below).toContainElement(aside().querySelector<HTMLElement>("[data-sidebar-user-row]"));
    fireEvent.click(trigger);
    expect(below).toHaveClass("contents");
    expect(below).not.toHaveClass("hidden");
  });

  it("closes the picker on a press outside it, and the person's card comes back (operator, 2026-11-15)", async () => {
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

  it("opens and closes in the same render as the rows it hides, so no frame draws the picker above New chat (operator, 2026-11-15)", async () => {
    // Every commit the browser could paint: the picker and the rows below it
    // (New chat, the nav, the chat list, the card) must never both be drawn
    // (the picker squeezed above New chat) nor both be gone (an empty column).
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

  it("puts the person's card aside in the same render as the chat search takes the list, and back when it empties (Frank, 2026-11-15)", () => {
    // "the user sticky bar at the bottom also goes during search": the results run to the column's foot.
    const commits: string[] = [];
    const onCommit = () => {
      const slot = document.querySelector("[data-sidebar-user-card-slot]");
      commits.push(slot?.classList.contains("hidden") ? "card hidden" : "card drawn");
    };
    render(
      <Profiler id="shell" onRender={onCommit}>
        <Harness />
      </Profiler>,
    );
    const slot = () => document.querySelector("[data-sidebar-user-card-slot]")!;
    expect(slot().contains(screen.getByRole("button", { name: /Ada Example/ }))).toBe(true);
    expect(slot()).toHaveClass("contents");
    const before = commits.length;
    fireEvent.click(screen.getByRole("button", { name: "type in the chat search" }));
    expect(commits.length).toBeGreaterThan(before);
    expect(new Set(commits.slice(before))).toEqual(new Set(["card hidden"]));
    expect(slot()).toHaveClass("hidden");
    // Hidden, not unmounted: it keeps its place and its menu's state.
    expect(screen.getByRole("button", { name: /Ada Example/, hidden: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "empty the chat search" }));
    expect(commits.at(-1)).toBe("card drawn");
    expect(slot()).toHaveClass("contents");
    expect(chatList.mounts).toBe(1);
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

describe("the footer", () => {
  it("opens the account panel from the person's card, beside the sidebar: who, Admin's tiles and rows, Theme, Help, Log out (Frank 2026-11-15)", async () => {
    render(<Harness />);
    const card = screen.getByRole("button", { name: /Ada Example/ });
    expect(card).toHaveAttribute("title", "Account and Admin");
    expect(card).toHaveAttribute("aria-haspopup", "dialog");
    expect(card.querySelector("[data-sidebar-user-avatar]")!.className).toContain("h-[26px] w-[26px]");
    expect(screen.getByText("Head of AI").className).toContain("text-[11px]");

    fireEvent.click(card);
    const panel = await screen.findByRole("dialog", { name: "Your account" });
    expect(panel).toHaveAttribute("data-presentation", "desktop");
    expect(panel.className).toContain("rounded-[20px]");
    expect(panel.className).toContain("shadow-floating");
    const head = panel.querySelector("[data-account-panel-head]")!;
    expect(head).toHaveTextContent("Ada Example");
    expect(head).toHaveTextContent("Head of AI");
    expect([...panel.querySelectorAll("[data-account-panel-tile]")].map((tile) => tile.textContent)).toEqual([
      "Accounts & Pools",
      "Routing & Models",
      "Usage",
      "Sharing",
      "Vault",
      "Resources",
    ]);
    expect([...panel.querySelectorAll("[data-account-panel-row]")].map((row) => row.getAttribute("data-account-panel-row"))).toEqual([
      "admin-maintenance",
      "admin-overview",
    ]);
    expect(within(panel).getByRole("button", { name: "Help" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Log out" })).toBeInTheDocument();

    // A tile goes through the sidebar's navigation, the panel closes, and focus is back on the card.
    fireEvent.click(within(panel).getByRole("link", { name: "Routing & Models" }));
    await waitFor(() => expect(state()).toContain("/admin/routing|"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /Ada Example/ })));
  });

  it("opens the person's own contact card from the panel's head (operator 2026-11-05)", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Ada Example/ }));
    const panel = await screen.findByRole("dialog", { name: "Your account" });
    fireEvent.click(within(panel).getByRole("link", { name: "Open your contact card" }));
    await waitFor(() => expect(state()).toContain("/manage/contacts?list=list_main&contact=op-card|"));
  });

  it("offers the Player One dashboard where people sign in with a Player One account, and only there (operator 2026-11-05)", async () => {
    signIn.mode = "platform";
    const { unmount } = render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Ada Example/ }));
    const link = within(await screen.findByRole("dialog")).getByRole("link", { name: /^Dashboard/ });
    expect(link).toHaveAttribute("href", "https://dashboard.1p.dev");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    unmount();

    signIn.mode = "password";
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Ada Example/ }));
    expect(within(await screen.findByRole("dialog")).queryByRole("link", { name: /^Dashboard/ })).toBeNull();
    signIn.mode = null;
  });

  it("turns the card's chevron over while the panel is open, by transform only, keyed on aria-expanded (B60)", async () => {
    render(<Harness />);
    const card = screen.getByRole("button", { name: /Ada Example/ });
    const chevron = card.querySelector("svg.lucide-chevron-right")!;
    expect(card.className).toContain("group");
    expect(chevron.getAttribute("class")).toContain("group-aria-expanded:rotate-180");
    expect(chevron.getAttribute("class")).toContain("motion-reduce:transition-none");
    expect(card).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(card);
    await screen.findByRole("dialog");
    expect(card).toHaveAttribute("aria-expanded", "true");
  });

  it("opens Admin's overview from its row", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Ada Example/ }));
    const panel = await screen.findByRole("dialog");
    fireEvent.click(within(panel).getByRole("link", { name: /^Admin overview/ }));
    await waitFor(() => expect(state()).toContain("/admin|"));
  });

  it("shows Trash only while it holds something, counted, and lit on /trash (B11)", () => {
    render(<Harness />);
    expect(screen.queryByRole("button", { name: /^Trash/ })).toBeNull();
    cleanup();

    trash.count = 3;
    render(<Harness />);
    const trashButton = screen.getByRole("button", { name: "Trash, 3 chats" });
    expect(trashButton).toHaveAttribute("title", "Trash (3)");
    // As tall as the account card beside it, so the two hover as equals. The
    // row's flex item is the context menu's wrapper, not the button, so the
    // wrapper is what stretches; a stretch on the button alone did nothing.
    expect(trashButton.parentElement?.className).toContain("self-stretch");
    expect(trashButton.className).toContain("min-h-8 w-11");
    // The count hangs off the bin icon, not the tall button's corner.
    const badge = trashButton.querySelector("[data-trash-count-badge]");
    expect(badge).toHaveTextContent("3");
    expect(badge?.parentElement?.querySelector("svg")).not.toBeNull();
    expect(badge?.parentElement).not.toBe(trashButton);
    expect(trashButton).toHaveTextContent("3");
    expect(trashButton).not.toHaveAttribute("aria-current");
    fireEvent.click(trashButton);
    expect(state()).toContain("/trash|");
    expect(screen.getByRole("button", { name: "Trash, 3 chats" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Trash, 3 chats" }).className).toContain("bg-sidebar-accent");
  });
});

describe("the drawer", () => {
  it("is the same column with the project selector as its title row, without the toggle or New chat, and with the Dashboard section (B13, B65, B75)", () => {
    render(<Harness presentation="drawer" />);
    const drawer = document.querySelector("aside[data-mobile-sidebar-drawer]")!;
    expect(drawer).not.toBeNull();
    expect(screen.queryByRole("button", { name: /sidebar/i })).toBeNull();
    const row = screen.getByLabelText("Choose project. Current project: Client Launch").closest("[data-sidebar-title-row]")!;
    expect(row.className).toContain("pl-3.5");
    expect(within(row as HTMLElement).getByRole("button", { name: "Search" })).toBeInTheDocument();
    expect(screen.queryByText("Acme")).toBeNull();
    expect(screen.getByRole("link", { name: "Dashboard" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^New chat/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Automations/ })).toBeNull();
    expect(drawer.textContent).not.toMatch(/Automation/i);
    // The drawer opens the section the route sits in.
    expect(screen.getByRole("link", { name: "Active Agents" })).toHaveAttribute("href", "/manage/active-agents/by-project");
    expect(screen.getByRole("button", { name: "Manage" })).toBeInTheDocument();
    expect(screen.getByTestId("chat-list")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Ada Example/ })).toBeInTheDocument();
  });

  it("never reads or writes the hidden choice", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(<Harness presentation="drawer" />);
    const drawer = document.querySelector("aside[data-mobile-sidebar-drawer]")!;
    expect(drawer).not.toHaveAttribute("aria-hidden");
    expect(drawer).not.toHaveAttribute("inert");
    expect(drawer.className).not.toContain("translate");
  });
});

describe("New chat under All projects (Frank, 2026-11-16)", () => {
  const allProjects = () => ({ ...scope.concrete(), allProjects: true, selectedProject: null, scopeProjectId: undefined });

  it("stays in the column and opens the project chooser in the page", async () => {
    scope.value = allProjects();
    render(<Harness path="/dashboard" />);
    const newChat = screen.getByRole("link", { name: /^New chat/ });
    expect(newChat).toHaveAttribute("href", "/new-chat");
    expect(newChat).not.toHaveAttribute("data-sidebar-navigation-current");
    fireEvent.click(newChat);
    await waitFor(() => expect(state()).toContain("/new-chat|"));
    expect(screen.getByRole("link", { name: /^New chat/ })).toHaveAttribute("data-sidebar-navigation-current", "true");
  });

  it("with a project chosen is today's New chat: a blank chat at /", async () => {
    render(<Harness path="/dashboard" />);
    const newChat = screen.getByRole("link", { name: /^New chat/ });
    expect(newChat).toHaveAttribute("href", "/");
    fireEvent.click(newChat);
    await waitFor(() => expect(state()).toMatch(/^\/\|/));
  });
});
