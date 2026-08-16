/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  listParams: [] as Array<Record<string, unknown>>,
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
    enabled: true,
    selectedProjectId: "project-a",
    setSelectedProjectId: vi.fn(),
  }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobList: (params: Record<string, unknown>) => {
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
  ResponsiveTabHeader: ({ children, actions, persistentActions }: {
    children: ReactNode;
    actions?: ReactNode;
    persistentActions?: ReactNode;
  }) => (
    <div data-testid="jobs-submenu">{children}{actions}{persistentActions}</div>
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
function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/jobs" element={<JobSelector />} />
        <Route path="/jobs/view/:view" element={<JobSelector />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.listParams = [];
});

describe("Jobs project scope", () => {
  it("defaults to the selected project and keeps view state when All projects is enabled", async () => {
    // Entering on the legacy query form also proves the redirect works.
    renderAt("/jobs?view=active");

    await waitFor(() => {
      expect(screen.getByTestId("location-path")).toHaveTextContent("/jobs/view/active");
    });
    expect(screen.getByTestId("location-search")).not.toHaveTextContent("view=");
    expect(screen.getByRole("heading", { name: "Jobs" })).toBeInTheDocument();
    expect(screen.getByText(/Background work that runs itself/)).toBeInTheDocument();
    const allProjects = screen.getByRole("switch", { name: "All projects" });
    const submenu = screen.getByTestId("jobs-submenu");
    const heading = screen.getByRole("heading", { name: "Jobs" });
    expect(submenu.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(submenu).toContainElement(allProjects);
    expect(allProjects).not.toBeChecked();
    expect(state.listParams.at(-1)).toEqual(expect.objectContaining({
      view: "active",
      projectId: "project-a",
    }));

    fireEvent.click(allProjects);

    await waitFor(() => {
      expect(screen.getByTestId("location-path")).toHaveTextContent("/jobs/view/active");
      expect(screen.getByTestId("location-search")).toHaveTextContent("scope=all");
      expect(state.listParams.at(-1)).not.toHaveProperty("projectId");
    });
    expect(allProjects).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Failed 2" }));

    await waitFor(() => {
      // The view is the path now; the scope stays a query and survives the move.
      expect(screen.getByTestId("location-path")).toHaveTextContent("/jobs/view/failed");
      const params = new URLSearchParams(screen.getByTestId("location-search").textContent ?? "");
      expect(params.get("scope")).toBe("all");
      expect(params.get("view")).toBeNull();
    });
  });
});
