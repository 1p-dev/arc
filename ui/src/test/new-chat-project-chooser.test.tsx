/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The page the sidebar's New chat opens under All projects (Frank,
 * 2026-11-16): the project picker's own list in the page, and a choice that
 * switches the scope to the project and opens a blank chat there, which the
 * blank chat's own rule then keeps rather than restoring the last project.
 * The real ProjectProvider runs, over a stubbed project list.
 */

const PROJECT_FIELDS = {
  description: null,
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-11T00:00:00.000Z",
  counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
};

const state = vi.hoisted(() => ({
  gateway: { status: "connected", request: vi.fn(), onStatus: vi.fn(() => () => undefined) },
  features: { methods: ["project.list", "project.pin.set"], events: [] as string[] },
  snapshot: { data: null, loading: false, error: null } as {
    data: { projects: Array<Record<string, unknown>>; pinnedProjectIds: string[] } | null;
    loading: boolean;
    error: string | null;
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useFeatures: () => state.features,
}));
vi.mock("@/monitors/hooks", () => ({ useMonitor: () => state.snapshot }));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: { start: vi.fn(), stop: vi.fn(), on: () => () => undefined, setPinnedProject: vi.fn() },
}));
const session = vi.hoisted(() => ({ clearSession: vi.fn() }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => session }));
// Creating a project has its own tests; here it is the dialog opening.
vi.mock("@/components/projects/CreateProjectDialog", () => ({
  CreateProjectDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="Create Project" /> : null),
}));

import { ProjectProvider, useProject } from "@/contexts/ProjectContext";
import { ALL_PROJECTS_SCOPE_SENTINEL, PROJECT_SCOPE_STORAGE_KEY, SELECTED_PROJECT_STORAGE_KEY } from "@/lib/project-scope";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";
import NewChatProject from "@/pages/NewChatProject";

const SECOND_ID = "11111111-1111-1111-1111-111111111111";
const PROJECTS = [
  { id: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME, ...PROJECT_FIELDS },
  { id: SECOND_ID, name: "Client Launch", avatar: { kind: "icon", value: "lucide:rocket" }, ...PROJECT_FIELDS },
];

/** Where the app is and what scope it holds, as the blank chat's page would read them. */
function Where() {
  const location = useLocation();
  const { scope } = useProject();
  return <output data-testid="where">{`${location.pathname}|${scope.kind === "project" ? scope.projectId : scope.kind}`}</output>;
}

function renderChooser() {
  return render(
    <MemoryRouter initialEntries={[NEW_CHAT_PROJECT_ROUTE]}>
      <ProjectProvider>
        <Routes>
          <Route path={NEW_CHAT_PROJECT_ROUTE} element={<NewChatProject />} />
          <Route path="/" element={<p>Blank chat</p>} />
        </Routes>
        <Where />
      </ProjectProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  session.clearSession.mockClear();
  // All projects, having last been in Default Project.
  localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, DEFAULT_PROJECT_ID);
  localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, ALL_PROJECTS_SCOPE_SENTINEL);
  state.snapshot = { data: { projects: PROJECTS, pinnedProjectIds: [] }, loading: false, error: null };
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the New chat project chooser", () => {
  it("is a page asking which project, listing every project with its icon and New project at the foot", () => {
    renderChooser();
    expect(screen.getByRole("heading", { name: "New chat" })).toBeInTheDocument();
    expect(screen.getByText(/Choose the project this chat belongs to/)).toBeInTheDocument();
    const list = screen.getByRole("region", { name: "Projects" });
    // The picker's own list, as a card in the page rather than a popup.
    expect(within(list).getByRole("searchbox", { name: "Search projects" })).toBeInTheDocument();
    const launch = within(list).getByRole("button", { name: "Client Launch" });
    expect(launch.querySelector("svg")).not.toBeNull();
    expect(within(list).getByRole("button", { name: DEFAULT_PROJECT_NAME })).toBeInTheDocument();
    // The heading and the list are one column, centred in the page.
    const column = list.closest("[data-new-chat-column]");
    expect(column).toHaveClass("mx-auto", "max-w-xl");
    expect(column).toContainElement(screen.getByRole("heading", { name: "New chat" }));
    // Under All projects no row is the current one.
    expect(within(list).queryByRole("button", { current: true })).toBeNull();

    fireEvent.click(within(list).getByRole("button", { name: "New project" }));
    expect(screen.getByRole("dialog", { name: "Create Project" })).toBeInTheDocument();
  });

  it("starts a blank chat in the project chosen, and the scope moves to it rather than to the last project", () => {
    renderChooser();
    expect(screen.getByTestId("where")).toHaveTextContent(`${NEW_CHAT_PROJECT_ROUTE}|allProjects`);

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Client Launch" }));
    });

    expect(screen.getByText("Blank chat")).toBeInTheDocument();
    // The chat open before the chooser does not paint on the blank one.
    expect(session.clearSession).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("where")).toHaveTextContent(`/|${SECOND_ID}`);
    expect(localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY)).toBe(SECOND_ID);
  });

  it("asks for a first project when there are none", () => {
    state.snapshot = { data: { projects: [], pinnedProjectIds: [] }, loading: false, error: null };
    renderChooser();
    expect(screen.getByText("No projects yet")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Projects" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(screen.getByRole("dialog", { name: "Create Project" })).toBeInTheDocument();
  });
});
