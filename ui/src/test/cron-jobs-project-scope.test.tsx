/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";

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
  addJob: vi.fn(),
  updateJob: vi.fn(),
  requireProjectId: vi.fn(),
  registerProjectEntityCreated: vi.fn(),
  lastProjectId: "project-one",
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
      addJob: state.addJob,
      updateJob: state.updateJob,
      removeJob: vi.fn(),
      runJob: vi.fn(),
      loadRuns: vi.fn(async () => ({ entries: [], total: 0, offset: 0, limit: 200, hasMore: false })),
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
      lastProjectId: state.lastProjectId,
      requireProjectId: state.requireProjectId,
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
  DEFAULT_PROJECT_ID: "00000000-0000-0000-0000-000000000000",
  DEFAULT_PROJECT_NAME: "Default Project",
  getEntityProjectIds: vi.fn(async () => []),
  reconcileProjectEntities: vi.fn(async () => undefined),
  registerProjectEntityCreated: (...args: unknown[]) => state.registerProjectEntityCreated(...args),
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
  default: ({
    job,
    onEdit,
    onClone,
    cloneDisabled,
    cloneDisabledReason,
  }: {
    job: { name: string };
    onEdit: () => void;
    onClone: () => void;
    cloneDisabled?: boolean;
    cloneDisabledReason?: string | null;
  }) => (
    <div>
      <span>{job.name}</span>
      <button type="button" onClick={onEdit}>Edit {job.name}</button>
      <button
        type="button"
        onClick={onClone}
        disabled={cloneDisabled}
        title={cloneDisabledReason ?? undefined}
      >
        Clone {job.name}
      </button>
    </div>
  ),
}));

vi.mock("@/components/cron/FlowTriggersSection", () => ({ default: () => null }));
vi.mock("@/components/cron/CronJobForm", () => ({
  default: ({
    onSubmit,
    editingJob,
    cloneSource,
  }: {
    onSubmit: (payload: Record<string, unknown>) => Promise<void>;
    editingJob: { id: string } | null;
    cloneSource?: { id: string } | null;
  }) => (
    <div role="dialog" aria-label="Scheduled job form">
      <span>
        {editingJob
          ? `Editing ${editingJob.id}`
          : cloneSource
            ? `Copying ${cloneSource.id}`
            : "Creating scheduled job"}
      </span>
      <button type="button" onClick={() => void onSubmit({ name: "Saved schedule" })}>
        Submit scheduled job
      </button>
    </div>
  ),
}));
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
    <TooltipProvider delayDuration={0}>
      <MemoryRouter initialEntries={[path]}>
        <LocationProbe />
        <Routes>
          <Route path="/cron" element={<CronJobs />} />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>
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
  state.addJob.mockReset().mockResolvedValue(cronJob("job-created", "Saved schedule"));
  state.updateJob.mockReset().mockResolvedValue(cronJob("job-one", "Saved schedule"));
  state.requireProjectId.mockReset().mockImplementation(() => (
    state.projectsEnabled && state.scopeReady && !state.allProjects
      ? state.lastProjectId
      : null
  ));
  state.registerProjectEntityCreated.mockReset().mockResolvedValue(undefined);
  state.lastProjectId = "project-one";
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
    expect(screen.getByText(/1 scheduled job in Client Launch; 1 active\./)).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
    expect(state.hookProjectIds.at(-1)).toBe("project-one");

    state.allProjects = true;
    view.rerenderPage();

    expect(screen.getByTestId("location")).toHaveTextContent("/cron");
    expect(screen.getByText("Launch follow-up")).toBeInTheDocument();
    expect(screen.getByText("Internal report")).toBeInTheDocument();
    expect(screen.getByText(/2 scheduled jobs across all projects; 2 active\./)).toBeInTheDocument();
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
    expect(screen.getByText(/2 scheduled jobs on this installation; 2 active\./)).toBeInTheDocument();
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

    expect(screen.getByText(/80 scheduled jobs in Client Launch; 75 active\./)).toBeInTheDocument();
    expect(screen.getByText("2 jobs running")).toBeInTheDocument();
    expect(screen.queryByText("Scheduler running")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load more (79 remaining)" }));
    expect(state.loadJobs).toHaveBeenCalledWith({ offset: 1, append: true });
  });

  it("disables create and clone in All projects while target-identified edits stay enabled", async () => {
    state.allProjects = true;

    renderPage();

    const create = screen.getByRole("button", { name: "New job" });
    expect(create).toBeDisabled();
    fireEvent.focus(create.parentElement!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Choose a project to create one");

    const clone = screen.getByRole("button", { name: "Clone Launch follow-up" });
    expect(clone).toBeDisabled();
    expect(clone).toHaveAttribute("title", "Choose a project to create one");

    fireEvent.click(screen.getByRole("button", { name: "Edit Launch follow-up" }));
    expect(screen.getByText("Editing job-one")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Submit scheduled job" }));

    await waitFor(() => expect(state.updateJob).toHaveBeenCalledWith("job-one", {
      name: "Saved schedule",
    }));
    expect(state.addJob).not.toHaveBeenCalled();
  });

  // Clone used to open an empty form: the page kept the job it was cloning
  // and never handed it to the form.
  it("opens Clone on a copy of the job and creates it on save", async () => {
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Clone Launch follow-up" }));
    expect(screen.getByText("Copying job-one")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Submit scheduled job" }));

    await waitFor(() => expect(state.addJob).toHaveBeenCalledWith({ name: "Saved schedule" }));
    expect(state.updateJob).not.toHaveBeenCalled();
    await waitFor(() => expect(state.registerProjectEntityCreated).toHaveBeenCalledWith(
      expect.anything(),
      "scheduled_task",
      "job-created",
      ["project-one"],
    ));
  });

  it("hard-stops a create submit after the scope changes to All or unresolved", () => {
    const view = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "New job" }));
    expect(screen.getByRole("dialog", { name: "Scheduled job form" })).toBeInTheDocument();

    state.allProjects = true;
    view.rerenderPage();
    fireEvent.click(screen.getByRole("button", { name: "Submit scheduled job" }));
    expect(state.requireProjectId).toHaveReturnedWith(null);
    expect(state.addJob).not.toHaveBeenCalled();

    state.allProjects = false;
    state.scopeReady = false;
    view.rerenderPage();
    expect(screen.queryByRole("dialog", { name: "Scheduled job form" })).not.toBeInTheDocument();
    expect(state.addJob).not.toHaveBeenCalled();
  });

  it("creates with the required concrete project and preserves Projects-disabled legacy creation", async () => {
    const concrete = renderPage();
    fireEvent.click(screen.getByRole("button", { name: "New job" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit scheduled job" }));

    await waitFor(() => expect(state.registerProjectEntityCreated).toHaveBeenCalledWith(
      expect.anything(),
      "scheduled_task",
      "job-created",
      ["project-one"],
    ));
    expect(state.requireProjectId).toHaveBeenCalled();
    concrete.unmount();

    state.projectsEnabled = false;
    state.allProjects = true;
    state.requireProjectId.mockClear();
    state.addJob.mockClear();
    state.registerProjectEntityCreated.mockClear();
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "New job" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit scheduled job" }));

    await waitFor(() => expect(state.addJob).toHaveBeenCalledWith({ name: "Saved schedule" }));
    expect(state.requireProjectId).not.toHaveBeenCalled();
    expect(state.registerProjectEntityCreated).not.toHaveBeenCalled();
  });

  // "Enabled" and "Disabled" are the stored field's words. A person pauses a
  // scheduled task and resumes it, so that is what the page says. The stored
  // field and the filter's query values are untouched.
  it("calls a stopped task paused and a running one active", () => {
    state.jobs = [
      cronJob("job-one", "Launch follow-up"),
      cronJob("job-three", "Quarterly tidy-up", false),
    ];
    state.membership = {
      "job-one": ["project-one"],
      "job-three": ["project-one"],
    };

    renderPage();

    // Paused jobs fold behind their group's label, which names the count.
    const paused = screen.getByRole("button", { name: "Paused 1" });
    expect(paused).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Quarterly tidy-up")).not.toBeInTheDocument();
    fireEvent.click(paused);
    expect(screen.getByText("Quarterly tidy-up")).toBeInTheDocument();
    expect(screen.getByText(/2 scheduled jobs in Client Launch; 1 active\./)).toBeInTheDocument();
    expect(screen.queryByText(/disabled/i)).toBeNull();
  });
});
