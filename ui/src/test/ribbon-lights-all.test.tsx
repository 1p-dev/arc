/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { ConnectedAppRail } from "@/components/app-rail/ConnectedAppRail";
import { resetAppRailOrderForTests } from "@/components/app-rail/useAppRailOrder";
import { useRailPress } from "@/components/app-rail/useRailPress";
import { ProjectSelector } from "@/components/ProjectSelector";
import { NewChatProjectLine } from "@/components/chat/NewChatProjectLine";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { readSidebarProjectScope, writeSidebarProjectScope } from "@/lib/sidebar-project-scope";

const project = (id: string, name: string) => ({
  id,
  name,
  description: null,
  avatar: { kind: "initials" as const },
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-11T00:00:00.000Z",
  counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
});

const [HARBOUR, ORCHARD, KILN] = [
  project("harbour", "Harbour"),
  project("orchard", "Orchard"),
  project("kiln", "Kiln"),
];

const state = vi.hoisted(() => ({
  mobile: false,
  project: {} as Record<string, unknown>,
  session: { clearSession: vi.fn(), resetChat: vi.fn(), setSelectedAgentId: vi.fn() },
  openChat: vi.fn(),
  inboxToList: vi.fn(() => false),
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => state.session }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Main" }] }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/hooks/useChatsNeedingYou", () => ({ useChatsNeedingYou: () => new Set<string>() }));
vi.mock("@/hooks/useOpenChat", () => ({ useOpenChat: () => state.openChat }));
vi.mock("@/components/inbox-unified/inbox-back", () => ({ useInboxRowToList: () => state.inboxToList }));

function resetProjectState(over: Record<string, unknown> = {}) {
  state.project = {
    enabled: true,
    ready: true,
    loading: false,
    allProjects: false,
    selectedProject: KILN,
    selectedProjectId: KILN.id,
    scopeProjectId: KILN.id,
    lastProjectId: KILN.id,
    projects: [HARBOUR, ORCHARD, KILN],
    pinnedProjectIds: new Set(["harbour", "orchard"]),
    canPinProjects: true,
    setProjectPinned: vi.fn(),
    setSelectedProjectId: vi.fn(),
    setAllProjects: vi.fn(),
    ...over,
  };
}

function makeGateway(railEntries: Array<{ kind: string; ref: string }> = []): GatewayClient {
  const answers: Record<string, unknown> = {
    "apps.rail.get": { entries: railEntries },
    "sidebar.chats.unread_summary": { all: 9, byProject: { harbour: 2, orchard: 3, kiln: 4 } },
    "sidebar.chats.get": { session: { sessionKey: "agent:marlow:aa:fair-1", agentId: "marlow", title: "Summer fair", unreadAgentCount: 2 } },
  };
  const request = vi.fn(async (method: string) =>
    method in answers ? { ok: true, payload: answers[method] } : { ok: false },
  );
  return {
    status: "connected",
    error: null,
    features: { methods: ["apps.rail.get", "apps.rail.update", "sidebar.chats.unread_summary"], events: [] },
    onStatus: () => () => {},
    on: () => () => {},
    request,
  } as unknown as GatewayClient;
}

async function mountRail(
  presentation: "desktop" | "drawer" = "desktop",
  initialPath = "/",
  railEntries: Array<{ kind: string; ref: string }> = [],
) {
  const onListed = vi.fn();
  const onNavigate = vi.fn();
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <GatewayContext.Provider value={makeGateway(railEntries)}>
        <ConnectedAppRail
          presentation={presentation}
          nav={filterNavTree(MAIN_NAV, {
            projects: true,
            concreteProject: true,
            advanced: false,
            development: false,
            promptCapture: false,
          })}
          ownPages={[]}
          pages={[]}
          pagesRead
          scopedAgentId={null}
          inboxBadge={null}
          activeFlowRuns={0}
          trashCount={0}
          card={null}
          listed={null}
          onListed={onListed}
          onEditPage={vi.fn()}
          onDeletePage={vi.fn()}
          onEmptyTrash={vi.fn()}
          onNavigate={onNavigate}
        />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return { onListed, onNavigate };
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetAppRailOrderForTests();
  state.mobile = false;
  resetProjectState();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(cleanup);

describe("untouched sidebar scope (never clicked a project)", () => {
  const litTileNames = () =>
    [...document.querySelectorAll("nav [data-app-rail-entry] [data-sidebar-touch-target].bg-sidebar-primary")].map(
      (el) => el.querySelector("[data-app-rail-name]")?.textContent?.trim(),
    );

  it("starts a never-arranged ribbon empty of pins with Manage at top, lights only Chats on /, and lights only All on Manage and Dashboard", async () => {
    await mountRail("desktop", "/");

    const railEntryNames = [...document.querySelectorAll("nav [data-app-rail-entry] [data-app-rail-name]")].map(
      (el) => el.textContent?.trim(),
    );
    expect(railEntryNames).toEqual(["Chats", "Inbox", "Dashboard", "Manage", "All"]);
    expect(litTileNames()).toEqual(["Chats"]);
    const allButton = screen.getByRole("button", { name: /^All/ });
    expect(allButton).not.toHaveClass("bg-sidebar-primary");
    expect(allButton).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.queryByRole("button", { name: /^Kiln/ })).not.toBeInTheDocument();

    // Chats badge reflects all-projects unread count (9) rather than Kiln's (4).
    const chatsEntry = document.querySelector('[data-app-rail-entry="builtin:chats"]');
    expect(chatsEntry?.textContent).toContain("9");

    // Clicking All still opens the project switcher with All projects marked current.
    await act(async () => {
      fireEvent.click(allButton);
    });
    const dialog = screen.getByRole("dialog", { name: "Switch project" });
    const allOption = within(dialog).getByRole("option", { name: "All projects" });
    expect(allOption).toHaveAttribute("aria-current", "true");
    expect(within(dialog).getByRole("option", { name: /Kiln/ })).not.toHaveAttribute("aria-current", "true");

    cleanup();
    await mountRail("desktop", "/agents");
    expect(litTileNames()).toEqual(["All"]);

    cleanup();
    await mountRail("desktop", "/dashboard");
    expect(litTileNames()).toEqual(["All"]);
  });

  it("lights a clicked project while staying on a chat, then returns light to the pinned chat on a fresh chat click", async () => {
    const pinnedKey = "agent:marlow:aa:fair-1";
    resetProjectState({ selectedProject: HARBOUR, selectedProjectId: HARBOUR.id, scopeProjectId: HARBOUR.id });
    await mountRail("desktop", "/chat/agent/marlow/aa/fair-1", [
      { kind: "project", ref: "harbour" },
      { kind: "chat", ref: pinnedKey },
    ]);

    expect(litTileNames()).toEqual(["Summer fair"]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Harbour/ }));
    });
    expect(litTileNames()).toEqual(["Harbour"]);

    // Clicking the already-open pinned chat returns the light to it.
    await act(async () => {
      fireEvent.click(screen.getByRole("link", { name: /^Summer fair/ }));
    });
    expect(litTileNames()).toEqual(["Summer fair"]);
  });

  it("shows All projects in red above the chat list on desktop and phone drawer while ProjectContext keeps its concrete project", () => {
    for (const phone of [false, true]) {
      state.mobile = phone;
      const { unmount } = render(
        <MemoryRouter initialEntries={["/"]}>
          <ProjectSelector />
        </MemoryRouter>,
      );

      const trigger = screen.getByLabelText("Choose project. Current scope: All projects");
      expect(trigger).toHaveTextContent("All projects");
      expect(screen.getByText("All projects")).toHaveClass("text-destructive");
      const dashboardButton = screen.getByLabelText("Open All projects dashboard");
      expect(dashboardButton.querySelector("[data-project-panel-avatar]")).toHaveClass("bg-red-700");
      unmount();
    }
  });

  it("switches to explicit All projects and asks which project when clicking lit All by hand on a blank chat", () => {
    const onListed = vi.fn();
    const onNavigate = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
    );
    const { result } = renderHook(
      () => ({
        rail: useRailPress({ presentation: "desktop", scopedAgentId: null, onListed, onNavigate }),
        path: useLocation().pathname,
      }),
      { wrapper },
    );

    // Before clicking All, New chat stays on concrete "/" (no extra step).
    expect(result.current.rail.chatsTo).toBe("/");

    // Clicking All projects from the lit All popover (here: true in untouched state) enters explicit allProjects.
    act(() => {
      result.current.rail.switchProject({ kind: "builtin", ref: "all", here: true });
    });

    expect(readSidebarProjectScope()).toBe("all");
    expect(state.project.setAllProjects).toHaveBeenCalledWith(true);
    expect(result.current.path).toBe("/new-chat");
  });

  it("narrows to the already-active concrete project without kicking an entity detail page off route", () => {
    const onListed = vi.fn();
    const onNavigate = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={["/jobs/job-1"]}>{children}</MemoryRouter>
    );
    const { result } = renderHook(
      () => ({
        rail: useRailPress({ presentation: "desktop", scopedAgentId: null, onListed, onNavigate }),
        path: useLocation().pathname,
      }),
      { wrapper },
    );

    act(() => {
      result.current.rail.switchProject({ kind: "project", ref: KILN.id, here: false });
    });

    expect(readSidebarProjectScope()).toBe("project");
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
    expect(result.current.path).toBe("/jobs/job-1");
  });

  it("keeps the concrete project in scope once explicitly selected without opening a project list, while Chats stays lit on /", async () => {
    writeSidebarProjectScope("project");
    await mountRail("desktop", "/");

    expect(litTileNames()).toEqual(["Chats"]);
    const kilnButton = screen.getByRole("button", { name: /^Kiln/ });
    expect(kilnButton).toHaveAttribute("aria-current", "true");
    expect(kilnButton).not.toHaveClass("bg-sidebar-primary");
    expect(kilnButton).not.toHaveAttribute("aria-haspopup", "dialog");
    expect(kilnButton).not.toHaveAttribute("title", "Kiln, switch project");
    expect(screen.getByRole("button", { name: /^All/ })).not.toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.getByRole("button", { name: /^All/ })).not.toHaveAttribute("title", "All, switch project");

    // Pressing the already-selected project opens nothing and lights Kiln while on the chat.
    await act(async () => {
      fireEvent.click(kilnButton);
    });
    expect(screen.queryByRole("dialog", { name: "Switch project" })).toBeNull();
    expect(litTileNames()).toEqual(["Kiln"]);
  });

  it("in the phone drawer, clicking lit All enters explicit All projects and opens /new-chat on a blank chat", () => {
    const onListed = vi.fn();
    const onNavigate = vi.fn();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
    );
    const { result } = renderHook(
      () => ({
        rail: useRailPress({ presentation: "drawer", scopedAgentId: null, onListed, onNavigate }),
        path: useLocation().pathname,
      }),
      { wrapper },
    );

    act(() => {
      result.current.rail.press({
        kind: "builtin",
        ref: "all",
        name: "All",
        look: { kind: "picture", source: { kind: "letters" }, seed: "all", fallbackIcon: () => null } as never,
        current: false,
        here: true,
      });
    });

    expect(onListed).toHaveBeenCalledWith("chats");
    expect(state.project.setAllProjects).toHaveBeenCalledWith(true);
    expect(result.current.path).toBe("/new-chat");
  });
});

describe("NewChatProjectLine", () => {
  it("uses solid muted-foreground contrast tokens (no opacity fade), omits All projects, and never narrows sidebarProjectScope", () => {
    const onSelect = vi.fn();
    render(
      <NewChatProjectLine
        project={KILN}
        projects={[HARBOUR, ORCHARD, KILN]}
        onSelectProject={onSelect}
      />,
    );

    const trigger = screen.getByRole("button", { name: /New chat in Kiln/i });
    expect(trigger).toHaveAttribute("data-new-chat-project-line", "true");
    expect(trigger).toHaveClass("text-muted-foreground");
    expect(trigger.className).not.toMatch(/text-muted-foreground\/\d+|text-foreground\/\d+|opacity-/);

    fireEvent.click(trigger);
    expect(screen.queryByRole("button", { name: "All projects" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Harbour" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Harbour" }));
    expect(onSelect).toHaveBeenCalledWith("harbour");
    expect(readSidebarProjectScope()).toBe("all");
  });

  it("opens as a bottom sheet on a phone", () => {
    state.mobile = true;
    const onSelect = vi.fn();
    render(
      <NewChatProjectLine
        project={KILN}
        projects={[HARBOUR, ORCHARD, KILN]}
        onSelectProject={onSelect}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /New chat in Kiln/i }));
    expect(document.querySelector("[data-responsive-sheet]")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "All projects" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Orchard" }));
    expect(onSelect).toHaveBeenCalledWith("orchard");
  });
});
