/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let resizeCallbacks: ResizeObserverCallback[] = [];

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  query: "",
  agentMonitorCalls: 0,
  membershipReady: true,
  membership: {
    alpha: ["project-a"],
    beta: ["project-b"],
  } as Record<string, string[]> | null,
  startAgentForgeSession: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    lastProjectId: "project-a",
    scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? "project-a"
      : undefined,
    selectedProjectId: "project-a",
    selectedProject: state.allProjects ? null : { id: "project-a", name: "Alpha Project" },
    setSelectedProjectId: vi.fn(),
    requireProjectId: () => state.scopeReady && state.projectsEnabled && !state.allProjects
      ? "project-a"
      : null,
  }),
}));

vi.mock("@/hooks/useProjectLinks", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/hooks/useProjectLinks")>();
  return {
    ...original,
    useProjectLinksState: () => ({
      membership: state.membership,
      ready: state.membershipReady,
    }),
  };
});

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => {
    state.agentMonitorCalls += 1;
    return {
      data: {
        agents: [
          {
            id: "alpha",
            name: "Alpha Agent",
            isDefault: false,
            sessions: { count: 0 },
            tags: ["Writing"],
          },
          {
            id: "beta",
            name: "Beta Agent",
            isDefault: false,
            sessions: { count: 0 },
            tags: ["Writing", "Research"],
            // Imported from a paired installation. Nothing else on the card
            // would say where this agent runs, so the badge is pinned below.
            executionKind: "a2a",
          },
        ],
      },
      loading: false,
      error: null,
    };
  },
  useAllTags: () => ({
    tags: [
      { tag: "Writing", position: 0, agentCount: 2 },
      { tag: "Research", position: 1, agentCount: 1 },
    ],
    loading: false,
    refetch: vi.fn(),
  }),
  reorderTagsRpc: vi.fn(),
}));

vi.mock("@/hooks/useAgentUsage", () => ({
  useAgentUsage: () => ({ usage: {} }),
  rankAgentsByUsage: (agents: Array<Record<string, unknown>>) => agents,
}));

vi.mock("@hello-pangea/dnd", () => ({
  DragDropContext: ({ children }: { children: ReactNode }) => <>{children}</>,
  Droppable: ({ children }: {
    children: (provided: Record<string, unknown>) => ReactNode;
  }) => children({
    innerRef: vi.fn(),
    droppableProps: {},
    placeholder: null,
  }),
  Draggable: ({ children }: {
    children: (
      provided: Record<string, unknown>,
      snapshot: { isDragging: boolean },
    ) => ReactNode;
  }) => children({
    innerRef: vi.fn(),
    draggableProps: {},
    dragHandleProps: {},
  }, { isDragging: false }),
}));

vi.mock("@/contexts/HeaderSearchContext", () => ({
  useHeaderSearch: () => ({ query: state.query }),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: vi.fn() }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    openWithPrompt: vi.fn(),
    activeDefinition: { prompts: [] },
  }),
  useAssistDefinition: vi.fn(),
}));

vi.mock("@/hooks/useStartAgentChat", () => ({
  useStartAgentChat: () => vi.fn(),
}));

vi.mock("@/lib/agent-forge-session", () => ({
  startAgentForgeSession: state.startAgentForgeSession,
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: vi.fn(),
}));

// The card reads several rules from this module and only the chat gate needs
// forcing, so the rest stay real. A factory that lists exports by hand goes red
// the next time the gallery reads a new one, which is how the remote badge
// broke this suite on 2026-09-20.
vi.mock("@/lib/agent-detail-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-detail-policy")>()),
  canChatWithAgent: () => false,
}));

vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  RowActionsDropdown: () => null,
}));

vi.mock("@/components/ProjectScopedEmptyState", () => ({
  EMPTY_STATE_BUTTON_SIZE: "lg",
  ProjectScopedEmptyState: ({ actions }: { actions: ReactNode }) => (
    <div data-testid="project-empty-state">
      <p>No agents in this project</p>
      {actions}
    </div>
  ),
}));

import { GatewayContext } from "@/gateway/store";
import { TooltipProvider } from "@/components/ui/tooltip";
import Agents from "@/pages/Agents";

const gateway = {
  status: "connected",
  request: vi.fn(),
  on: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
};

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function PageTree({ initialEntry }: { initialEntry: string }) {
  return (
    <GatewayContext.Provider value={gateway as never}>
      <TooltipProvider delayDuration={0}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <LocationProbe />
          <Routes>
            <Route path="/agents" element={<Agents />} />
            {/* The tag filter is a route now, so the table needs it or a tab
                click navigates the page out from under the assertions. */}
            <Route path="/agents/tag/:tag" element={<Agents />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </GatewayContext.Provider>
  );
}

function renderPage(initialEntry = "/agents") {
  const result = render(<PageTree initialEntry={initialEntry} />);
  return {
    ...result,
    rerenderPage: () => result.rerender(<PageTree initialEntry={initialEntry} />),
  };
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.query = "";
  state.agentMonitorCalls = 0;
  state.membershipReady = true;
  state.membership = {
    alpha: ["project-a"],
    beta: ["project-b"],
  };
  state.startAgentForgeSession.mockReset().mockResolvedValue("agent:main:aa:forge");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resizeCallbacks = [];
});

describe("Agents project scope", () => {
  it("disables the real New agent action in All and passes an explicit project when concrete", async () => {
    state.allProjects = true;
    const allView = renderPage();
    const disabledButton = screen.getByRole("button", { name: "New agent" });
    expect(disabledButton).toBeDisabled();
    fireEvent.focus(disabledButton.parentElement!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Choose a project to create one",
    );
    fireEvent.click(disabledButton);
    expect(state.startAgentForgeSession).not.toHaveBeenCalled();
    allView.unmount();

    state.allProjects = false;
    renderPage();
    const enabledButton = screen.getByRole("button", { name: "New agent" });
    expect(enabledButton).toBeEnabled();
    fireEvent.click(enabledButton);
    await waitFor(() => expect(state.startAgentForgeSession).toHaveBeenCalledWith(
      expect.objectContaining({ projectsEnabled: true, projectId: "project-a" }),
    ));
  });

  it("shows one New agent in a project with no agents, the empty state's, and the header's returns with agents", () => {
    // A phone showed the header's New agent and the empty state's at once (roll 33).
    state.membership = { alpha: ["project-b"], beta: ["project-b"] };
    const view = renderPage();
    const empty = screen.getByTestId("project-empty-state");
    expect(screen.getAllByRole("button", { name: "New agent" })).toHaveLength(1);
    expect(empty).toContainElement(screen.getByRole("button", { name: "New agent" }));

    state.membership = { alpha: ["project-a"], beta: ["project-b"] };
    view.rerenderPage();
    expect(screen.queryByTestId("project-empty-state")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New agent" })).toHaveLength(1);
  });

  it("keeps the header's New agent where the empty state has none: a search that finds nothing", () => {
    state.query = "zzzz";
    renderPage();
    expect(screen.getByText("No agents match")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New agent" })).toBeEnabled();
  });

  it("crosses the context scope with tag and query filters without rewriting the route", () => {
    const view = renderPage("/agents?view=cards");

    const navigation = screen.getByRole("navigation", { name: "Agent filters" });
    const heading = screen.getByRole("heading", { name: "Agents" });

    expect(
      navigation.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
    expect(screen.getByText(/Showing agents in Alpha Project/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Writing 1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Research/ })).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Alpha Agent" })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Beta Agent" })).not.toBeInTheDocument();

    state.allProjects = true;
    view.rerenderPage();

    expect(screen.getByTestId("location")).toHaveTextContent("/agents?view=cards");
    expect(screen.getByRole("button", { name: "All 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Writing 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Research 1" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Alpha Agent" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Beta Agent" })).toBeInTheDocument();

    state.query = "Beta";
    view.rerenderPage();
    expect(screen.queryByRole("img", { name: "Alpha Agent" })).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Beta Agent" })).toBeInTheDocument();
    state.query = "";
    view.rerenderPage();

    fireEvent.click(screen.getByRole("button", { name: "Research 1" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/agents/tag/Research");
    expect(screen.queryByRole("img", { name: "Alpha Agent" })).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Beta Agent" })).toBeInTheDocument();

    state.allProjects = false;
    view.rerenderPage();
    expect(screen.getByTestId("location")).toHaveTextContent("/agents?view=cards");
    expect(screen.queryByRole("button", { name: /Research/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All 1" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("img", { name: "Alpha Agent" })).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Beta Agent" })).not.toBeInTheDocument();
  });

  /**
   * A shared agent sits in this gallery like any other, so the card is the
   * only place that can say it runs somewhere else. Read from the execution
   * kind the roster carries, never from the id: a local agent renamed to look
   * remote must stay unbadged.
   */
  it("marks the agent that runs on a paired installation, and only that one", () => {
    state.allProjects = true;

    renderPage("/agents?view=cards");

    const beta = screen.getByRole("heading", { name: "Beta Agent" });
    const alpha = screen.getByRole("heading", { name: "Alpha Agent" });
    expect(beta.parentElement?.querySelector("[data-remote-agent-badge]")).not.toBeNull();
    expect(alpha.parentElement?.querySelector("[data-remote-agent-badge]")).toBeNull();
    expect(document.querySelectorAll("[data-remote-agent-badge]")).toHaveLength(1);
  });

  it("fills the top of each card with the agent's picture and sets the name on it", () => {
    state.allProjects = true;

    renderPage("/agents?view=cards");

    const picture = screen.getByRole("img", { name: "Alpha Agent" });
    const heading = screen.getByRole("heading", { name: "Alpha Agent" });
    expect(picture).toHaveClass("absolute", "inset-0", "h-full", "w-full", "object-cover");
    expect(picture.parentElement).toContainElement(heading);
  });

  it("keeps fitting tabs beside All and moves only the remainder into the ellipsis", async () => {
    let viewportWidth = 1_000;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function () {
      return this.firstElementChild?.hasAttribute("data-tab-header-tabs") ? viewportWidth : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function () {
      if (this.hasAttribute("data-agent-filter-leading")) return 50;
      if (this.getAttribute("data-agent-filter-measure") === "Writing") return 72;
      if (this.getAttribute("data-agent-filter-measure") === "Research") return 80;
      return 0;
    });
    state.allProjects = true;
    renderPage("/agents");

    const navigation = screen.getByRole("navigation", { name: "Agent filters" });
    const viewport = navigation.querySelector<HTMLElement>("[data-tab-header-tabs]")?.parentElement;
    const allTab = navigation.querySelector<HTMLElement>("[data-agent-filter-leading]");
    const writingMeasure = document.querySelector<HTMLElement>("[data-agent-filter-measure='Writing']");
    const researchMeasure = document.querySelector<HTMLElement>("[data-agent-filter-measure='Research']");
    expect(viewport).not.toBeNull();
    expect(allTab).not.toBeNull();
    expect(writingMeasure).not.toBeNull();
    expect(researchMeasure).not.toBeNull();

    viewportWidth = 225;
    expect(viewport?.clientWidth).toBe(225);
    expect(allTab?.offsetWidth).toBe(50);
    expect(writingMeasure?.offsetWidth).toBe(72);
    expect(researchMeasure?.offsetWidth).toBe(80);
    expect(resizeCallbacks.length).toBeGreaterThan(0);

    await act(async () => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
      await new Promise((resolve) => window.setTimeout(resolve, 75));
    });

    const moreFilters = await screen.findByRole("button", { name: "More agent filters" });
    const allTabButton = screen.getByRole("button", { name: "All 2" });
    const writingTab = screen.getByRole("button", { name: "Writing 2" });
    const newAgent = screen.getByRole("button", { name: "New agent" });
    const overflowIcon = moreFilters.querySelector("svg");
    // One control height at every width: a 44px button was taller than the
    // strip around it and stretched the whole row on phones. New agent has
    // moved up to the page header, where there is room for its label at any
    // width, so only the filter overflow still collapses to an icon.
    expect(newAgent).toHaveClass("h-8", "text-xs");
    expect(moreFilters).toHaveClass("h-8", "w-8", "shrink-0", "self-center");
    expect(overflowIcon).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Research 1" })).not.toBeInTheDocument();
    expect(
      allTabButton.compareDocumentPosition(writingTab) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      writingTab.compareDocumentPosition(moreFilters) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      moreFilters.compareDocumentPosition(newAgent) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(moreFilters);

    expect(await screen.findByRole("button", { name: "Research 1" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Writing 2" })).toHaveLength(1);

    fireEvent.click(moreFilters);
    const totalMobileHeaderWidth = 320;
    const mobilePersistentRailAndPadding = 120;
    viewportWidth = totalMobileHeaderWidth - mobilePersistentRailAndPadding;
    await act(async () => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
      await new Promise((resolve) => window.setTimeout(resolve, 75));
    });

    expect(screen.queryByRole("button", { name: "Writing 2" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More agent filters" })).toBeVisible();
    expect(screen.getByRole("button", { name: "New agent" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "More agent filters" }));
    expect(await screen.findByRole("button", { name: "Writing 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Research 1" })).toBeInTheDocument();
  });

  it("leads the filter strip with Back to Agents on a tag route only, going to the bare list", async () => {
    renderPage("/agents/tag/Writing");
    const back = await screen.findByRole("button", { name: "Back to Agents" });
    expect(back.closest("[data-tab-header-leading]")).not.toBeNull();

    fireEvent.click(back);
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/agents$/);
    });
    expect(screen.queryByRole("button", { name: "Back to Agents" })).not.toBeInTheDocument();
  });

  it("does not mount the cached agent list while project scope is unresolved", () => {
    state.scopeReady = false;

    renderPage();

    expect(screen.getByText("Loading project scope...", { selector: "[role='status']" })).toBeInTheDocument();
    expect(state.agentMonitorCalls).toBe(0);
    expect(screen.queryByRole("img", { name: "Alpha Agent" })).not.toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Beta Agent" })).not.toBeInTheDocument();
  });

  it("does not expose global cards or counts before selected-project membership is authoritative", () => {
    state.membershipReady = false;
    state.membership = null;

    renderPage();

    expect(screen.getByRole("button", { name: "All —" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Writing —" })).toBeInTheDocument();
    expect(screen.getByText("Loading project agents...")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Alpha Agent" })).not.toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Beta Agent" })).not.toBeInTheDocument();
  });

  it("uses the legacy global gallery and hides the switch when Projects is unavailable", () => {
    state.projectsEnabled = false;
    state.allProjects = true;
    state.membershipReady = true;
    state.membership = null;

    renderPage("/agents");

    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All 2" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Alpha Agent" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Beta Agent" })).toBeInTheDocument();
  });
});
