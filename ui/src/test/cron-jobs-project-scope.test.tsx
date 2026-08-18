/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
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
  hookCalls: 0,
}));

vi.mock("@/hooks/useCronJobs", () => ({
  useCronJobs: (projectId?: string) => {
    state.hookCalls += 1;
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
      enabled: state.projectsEnabled,
      ready: state.scopeReady,
      allProjects: state.allProjects,
      scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
        ? selectedProject.id
        : undefined,
      selectedProject: state.allProjects ? null : selectedProject,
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
  useSiteAssist: () => ({
    openWithPrompt: vi.fn(),
    activeDefinition: { prompts: [] },
  }),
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

function PageTree({ path }: { path: string }) {
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname}{location.search}</output>;
  }

  return (
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/cron" element={<CronJobs />} />
      </Routes>
    </MemoryRouter>
  );
}

function renderPage(path = "/cron") {
  const result = render(<PageTree path={path} />);
  return {
    ...result,
    rerenderPage: () => result.rerender(<PageTree path={path} />),
  };
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.hookCalls = 0;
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
  it("follows the context scope without adding page-local scope state", () => {
    const view = renderPage();

    const newJob = screen.getByRole("button", { name: "New job" });
    const title = screen.getByRole("heading", { name: "Scheduled Jobs" });
    // The page has no search box of its own any more: the header input filters
    // this list, so there is nothing here to order against.
    expect(screen.queryByRole("textbox", { name: "Search scheduled jobs" })).toBeNull();
    expect(title.compareDocumentPosition(newJob) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newJob).toHaveClass("h-8", "text-xs");
    expect(newJob).not.toHaveClass("min-h-11");
    expect(screen.getByRole("heading", { name: "Scheduled Jobs" })).toBeInTheDocument();
    expect(screen.getByText("Launch follow-up")).toBeInTheDocument();
    expect(screen.queryByText("Internal report")).not.toBeInTheDocument();
    expect(screen.getByText(/1 scheduled job in Client Launch; 1 enabled\./)).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
    expect(state.hookProjectIds.at(-1)).toBe("project-one");

    state.allProjects = true;
    view.rerenderPage();

    expect(screen.getByTestId("location")).toHaveTextContent("/cron");
    expect(screen.getByText("Launch follow-up")).toBeInTheDocument();
    expect(screen.getByText("Internal report")).toBeInTheDocument();
    expect(screen.getByText(/2 scheduled jobs across all projects; 2 enabled\./)).toBeInTheDocument();
    expect(state.hookProjectIds.at(-1)).toBeUndefined();
  });

  it("names an empty selected-project scope and points to the global project menu", () => {
    state.jobs = [cronJob("job-two", "Internal report")];
    state.membership = { "job-two": ["project-two"] };

    renderPage();

    expect(screen.getByText("No scheduled jobs in Client Launch")).toBeInTheDocument();
    expect(
      screen.getByText("Create one for this project, or choose All projects from the project menu to check elsewhere."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Internal report")).not.toBeInTheDocument();
  });

  it("does not mount cron requests while project scope is unresolved", () => {
    state.scopeReady = false;

    renderPage();

    expect(screen.getByText("Loading project scope...", { selector: "[role='status']" })).toBeInTheDocument();
    expect(state.hookCalls).toBe(0);
    expect(screen.queryByText("Launch follow-up")).not.toBeInTheDocument();
  });

  it("keeps the legacy global list without all-projects chrome when Projects are unavailable", () => {
    state.projectsEnabled = false;
    state.allProjects = true;

    renderPage();

    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
    expect(screen.getByText("Launch follow-up")).toBeInTheDocument();
    expect(screen.getByText("Internal report")).toBeInTheDocument();
    expect(screen.getByText(/2 scheduled jobs on this instance; 2 enabled\./)).toBeInTheDocument();
    expect(state.hookProjectIds.at(-1)).toBeUndefined();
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
