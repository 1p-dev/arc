/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  listParams: [] as Array<Record<string, unknown>>,
  listHookCalls: 0,
}));

vi.mock("@/contexts/HeaderSearchContext", () => ({
  useHeaderSearch: () => ({ query: "" }),
}));

// The page header carries the assist button, which needs the panel provider.
vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? "project-a"
      : undefined,
    selectedProjectId: "project-a",
    setSelectedProjectId: vi.fn(),
  }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ listJobsPaged: vi.fn(async () => ({ jobs: [], total: 0, offset: 0, limit: 1000 })) }),
  useJobList: (params: Record<string, unknown>) => {
    state.listHookCalls += 1;
    state.listParams.push(params);
    return {
      jobs: [],
      total: 3,
      counts: {
        active: 1,
        all: 3,
        working: 0,
        needs_input: 0,
        paused: 0,
        completed: 0,
        failed: 2,
        cancelled: 0,
        archived: 0,
      },
      loading: false,
    };
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: [] } }),
}));

vi.mock("@/components/ui/responsive-tab-header", () => ({
  ResponsiveTabHeader: ({ leading, children, actions, persistentActions }: {
    leading?: ReactNode;
    children: ReactNode;
    actions?: ReactNode;
    persistentActions?: ReactNode;
  }) => (
    <div data-testid="jobs-submenu">{leading}{children}{actions}{persistentActions}</div>
  ),
  ResponsiveTab: ({ children, onClick, count }: {
    children: ReactNode;
    onClick?: () => void;
    count?: number | null;
  }) => (
    <button type="button" onClick={onClick}>
      {children}{count !== undefined ? ` ${count ?? "—"}` : null}
    </button>
  ),
}));

import JobSelector from "@/pages/JobSelector";

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <output data-testid="location-search">{location.search}</output>
      <output data-testid="location-path">{location.pathname}</output>
    </>
  );
}

/** The real route table for the list: the views are paths, not a query. */
function PageTree({ entry }: { entry: string }) {
  return (
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/jobs" element={<JobSelector />} />
        <Route path="/jobs/view/:view" element={<JobSelector />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>
  );
}

function renderAt(entry: string) {
  const result = render(<PageTree entry={entry} />);
  return {
    ...result,
    rerenderPage: () => result.rerender(<PageTree entry={entry} />),
  };
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.listParams = [];
  state.listHookCalls = 0;
});

describe("Jobs project scope", () => {
  it("defaults to the selected project and keeps view state when context widens", async () => {
    // Entering on the legacy query form also proves the redirect works.
    const view = renderAt("/jobs?view=active");

    await waitFor(() => {
      expect(screen.getByTestId("location-path")).toHaveTextContent("/jobs/view/active");
    });
    expect(screen.getByTestId("location-search")).not.toHaveTextContent("view=");
    expect(screen.getByRole("heading", { name: "Jobs" })).toBeInTheDocument();
    expect(screen.getByText(/Background work that runs itself/)).toBeInTheDocument();
    const submenu = screen.getByTestId("jobs-submenu");
    const heading = screen.getByRole("heading", { name: "Jobs" });
    expect(submenu.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
    expect(state.listParams.at(-1)).toEqual(expect.objectContaining({
      view: "active",
      projectId: "project-a",
    }));

    state.allProjects = true;
    view.rerenderPage();

    await waitFor(() => {
      expect(screen.getByTestId("location-path")).toHaveTextContent("/jobs/view/active");
      expect(screen.getByTestId("location-search")).not.toHaveTextContent("scope=all");
      expect(state.listParams.at(-1)).not.toHaveProperty("projectId");
    });

    fireEvent.click(screen.getByRole("button", { name: "Failed 2" }));

    await waitFor(() => {
      // The view stays URL-owned; project scope stays context-owned.
      expect(screen.getByTestId("location-path")).toHaveTextContent("/jobs/view/failed");
      const params = new URLSearchParams(screen.getByTestId("location-search").textContent ?? "");
      expect(params.get("scope")).toBeNull();
      expect(params.get("view")).toBeNull();
    });
  });

  it.each([
    ["all", "/jobs"],
    ["active", "/jobs/view/active"],
    ["needs_input", "/jobs/view/needs-input"],
    ["paused", "/jobs/view/paused"],
    ["completed", "/jobs/view/completed"],
    ["failed", "/jobs/view/failed"],
    ["cancelled", "/jobs/view/cancelled"],
    ["archived", "/jobs/view/archived"],
  ] as const)("keeps all-projects scope across the %s view", (expectedView, route) => {
    state.allProjects = true;

    renderAt(route);

    expect(state.listParams.at(-1)).toEqual(expect.objectContaining({ view: expectedView }));
    expect(state.listParams.at(-1)).not.toHaveProperty("projectId");
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
  });

  it("leads the strip with Back to Jobs on a view route only, going to the bare list", () => {
    renderAt("/jobs/view/failed");
    const back = screen.getByRole("button", { name: "Back to Jobs" });
    expect(screen.getByTestId("jobs-submenu").firstElementChild).toBe(back);

    fireEvent.click(back);
    expect(screen.getByTestId("location-path")).toHaveTextContent(/^\/jobs$/);
    expect(screen.queryByRole("button", { name: "Back to Jobs" })).not.toBeInTheDocument();
  });

  it("does not mount the jobs request while project scope is unresolved", () => {
    state.scopeReady = false;

    renderAt("/jobs");

    expect(screen.getByText("Loading project scope...", { selector: "[role='status']" })).toBeInTheDocument();
    expect(state.listHookCalls).toBe(0);
  });

  it("uses the legacy global Jobs view without all-projects chrome when Projects are unavailable", () => {
    state.projectsEnabled = false;
    state.allProjects = true;

    renderAt("/jobs/view/active");

    expect(state.listParams.at(-1)).not.toHaveProperty("projectId");
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
  });
});
