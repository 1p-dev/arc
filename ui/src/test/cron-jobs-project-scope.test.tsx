/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  jobs: [] as Array<Record<string, unknown>>,
  membership: {} as Record<string, string[]>,
  hookProjectIds: [] as Array<string | undefined>,
  totalOverride: null as number | null,
  hasMore: false,
  summaryOverride: null as {
    total: number;
    enabledCount: number;
    runningCount: number;
    nextRunAtMs: number | null;
  } | null,
  loadJobs: vi.fn(),
  loadStatus: vi.fn(),
}));

vi.mock("@/hooks/useCronJobs", () => ({
  useCronJobs: (projectId?: string) => {
    state.hookProjectIds.push(projectId);
    const scopedJobs = projectId
      ? state.jobs.filter((job) => state.membership[String(job.id)]?.includes(projectId))
      : state.jobs;
    return {
      jobs: scopedJobs,
      total: state.totalOverride ?? scopedJobs.length,
      hasMore: state.hasMore,
      summary: state.summaryOverride ?? {
        total: scopedJobs.length,
        enabledCount: scopedJobs.filter((job) => job.enabled).length,
        runningCount: 0,
        nextRunAtMs: null,
      },
      loading: false,
      error: null,
      status: {
        running: false,
        jobCount: scopedJobs.length,
        enabledCount: scopedJobs.filter((job) => job.enabled).length,
      },
      loadJobs: state.loadJobs,
      loadStatus: state.loadStatus,
      addJob: vi.fn(),
      updateJob: vi.fn(),
      removeJob: vi.fn(),
      runJob: vi.fn(),
      loadRuns: vi.fn(),
    };
  },
}));

vi.mock("@/contexts/ProjectContext", () => {
  const selectedProject = {
    id: "project-one",
    name: "Client Launch",
    description: null,
    avatar: { kind: "initials" },
    counts: {},
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
  return {
    useProject: () => ({
      enabled: true,
      selectedProject,
      selectedProjectId: selectedProject.id,
      projects: [selectedProject],
      loading: false,
    }),
  };
});

vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectLinks: () => state.membership,
  isEntityInProject: (
    membership: Record<string, string[]> | null,
    entityId: string,
    projectId: string,
  ) => membership === null || membership[entityId]?.includes(projectId) === true,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ status: "connected" }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
}));

vi.mock("@/monitors/projects", () => ({
  reconcileProjectEntities: vi.fn(async () => undefined),
  registerProjectEntityCreated: vi.fn(async () => undefined),
  registerProjectEntityDeleted: vi.fn(async () => undefined),
}));

vi.mock("@/contexts/PageSubtitleContext", () => ({
  usePageSubtitle: vi.fn(),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
}));

vi.mock("@/components/cron/CronJobRow", () => ({
  default: ({ job }: { job: { name: string } }) => <div>{job.name}</div>,
}));

vi.mock("@/components/cron/FlowTriggersSection", () => ({ default: () => null }));
vi.mock("@/components/cron/CronJobForm", () => ({ default: () => null }));
vi.mock("@/components/cron/CronRunHistory", () => ({ default: () => null }));

import CronJobs from "@/pages/CronJobs";

function cronJob(id: string, name: string, enabled = true) {
  return {
    id,
    name,
    enabled,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: name },
    state: {},
  };
}

function renderPage(path = "/cron") {
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname}{location.search}</output>;
  }

  return render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/cron" element={<CronJobs />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.loadJobs.mockReset();
  state.loadStatus.mockReset();
  state.hookProjectIds = [];
  state.totalOverride = null;
  state.hasMore = false;
  state.summaryOverride = null;
  state.jobs = [
    cronJob("job-one", "Launch follow-up"),
    cronJob("job-two", "Internal report"),
  ];
  state.membership = {
    "job-one": ["project-one"],
    "job-two": ["project-two"],
  };
});

describe("CronJobs project scope", () => {
  it("defaults to the selected project and switches to all projects through the URL", () => {
    renderPage();

    const scopeSwitch = screen.getByRole("switch", { name: "All projects" });
    const newJob = screen.getByRole("button", { name: "New job" });
    const title = screen.getByRole("heading", { name: "Scheduled Jobs" });
    const search = screen.getByRole("textbox", { name: "Search scheduled jobs" });
    // Both controls live in the page header's right column now, so the title
    // leads and the search field still follows the whole header block.
    expect(title.compareDocumentPosition(scopeSwitch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title.compareDocumentPosition(newJob) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newJob.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newJob).toHaveClass("h-8", "text-xs");
    expect(newJob).not.toHaveClass("min-h-11");
    expect(screen.getByRole("heading", { name: "Scheduled Jobs" })).toBeInTheDocument();
    expect(screen.getByText("Launch follow-up")).toBeInTheDocument();
    expect(screen.queryByText("Internal report")).not.toBeInTheDocument();
    expect(screen.getByText(/1 scheduled job in Client Launch; 1 enabled\./)).toBeInTheDocument();
    expect(scopeSwitch).not.toBeChecked();
    expect(state.hookProjectIds.at(-1)).toBe("project-one");

    fireEvent.click(scopeSwitch);

    expect(screen.getByTestId("location")).toHaveTextContent("/cron?scope=all");
    expect(screen.getByText("Launch follow-up")).toBeInTheDocument();
    expect(screen.getByText("Internal report")).toBeInTheDocument();
    expect(screen.getByText(/2 scheduled jobs across all projects; 2 enabled\./)).toBeInTheDocument();
    expect(state.hookProjectIds.at(-1)).toBeUndefined();
  });

  it("names an empty selected-project scope and points to the all-projects switch", () => {
    state.jobs = [cronJob("job-two", "Internal report")];
    state.membership = { "job-two": ["project-two"] };

    renderPage();

    expect(screen.getByText("No scheduled jobs in Client Launch")).toBeInTheDocument();
    expect(
      screen.getByText("Create one for this project, or switch on All projects to check elsewhere."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Internal report")).not.toBeInTheDocument();
  });

  it("uses the authoritative scope summary and pages beyond the first 50 rows", () => {
    state.jobs = [cronJob("job-one", "Launch follow-up")];
    state.membership = { "job-one": ["project-one"] };
    state.totalOverride = 80;
    state.hasMore = true;
    state.summaryOverride = {
      total: 80,
      enabledCount: 75,
      runningCount: 2,
      nextRunAtMs: null,
    };

    renderPage();

    expect(screen.getByText(/80 scheduled jobs in Client Launch; 75 enabled\./)).toBeInTheDocument();
    expect(screen.getByText("2 jobs running")).toBeInTheDocument();
    expect(screen.queryByText("Scheduler running")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load more (79 remaining)" }));
    expect(state.loadJobs).toHaveBeenCalledWith({ offset: 1, append: true });
  });
});
