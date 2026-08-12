/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  listParams: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/contexts/HeaderSearchContext", () => ({
  useHeaderSearch: () => ({ query: "" }),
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
  ResponsiveTab: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}));

import JobSelector from "@/pages/JobSelector";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

beforeEach(() => {
  state.listParams = [];
});

describe("Jobs project scope", () => {
  it("defaults to the selected project and keeps view state when All projects is enabled", async () => {
    render(
      <MemoryRouter initialEntries={["/jobs?view=active"]}>
        <JobSelector />
        <LocationProbe />
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { name: "Jobs" })).toBeInTheDocument();
    expect(screen.getByText("Search and manage jobs.")).toBeInTheDocument();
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
      expect(screen.getByTestId("location-search")).toHaveTextContent("view=active");
      expect(screen.getByTestId("location-search")).toHaveTextContent("scope=all");
      expect(state.listParams.at(-1)).not.toHaveProperty("projectId");
    });
    expect(allProjects).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Failed 2" }));

    await waitFor(() => {
      const params = new URLSearchParams(screen.getByTestId("location-search").textContent ?? "");
      expect(params.get("view")).toBe("failed");
      expect(params.get("scope")).toBe("all");
    });
  });
});
