/** @vitest-environment jsdom */

/**
 * The Scheduled pages as the operator uses them (redesign of 2026-10-13):
 * the list groups what runs, what needs attention, what is next and what is
 * paused, each row with its strip of recent runs; a job's own page has its
 * facts, its actions, its runs and what it does. Real rows and tables; the data
 * hooks are stubbed.
 */

import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { CronJob, CronRunLogEntry } from "@/components/cron/cron-utils";

const NOW = Date.now();
const MIN = 60_000;

const state = vi.hoisted(() => ({
  jobs: [] as CronJob[],
  runs: [] as CronRunLogEntry[],
  allProjects: false,
  projectIds: [] as string[],
  loadJobs: vi.fn(),
  loadStatus: vi.fn(),
  updateJob: vi.fn(),
  removeJob: vi.fn(),
  runJob: vi.fn(),
  loadRuns: vi.fn(),
}));

vi.mock("@/hooks/useCronJobs", () => ({
  useCronJobs: () => ({
    jobs: state.jobs,
    total: state.jobs.length,
    hasMore: false,
    summary: {
      total: state.jobs.length,
      enabledCount: state.jobs.filter((job) => job.enabled).length,
      runningCount: state.jobs.filter((job) => job.state.runningAtMs).length,
      nextRunAtMs: null,
    },
    loading: false,
    error: null,
    status: { running: true, jobCount: state.jobs.length, enabledCount: 0, timezone: "Europe/London" },
    loadJobs: state.loadJobs,
    loadStatus: state.loadStatus,
    addJob: vi.fn(),
    updateJob: state.updateJob,
    removeJob: state.removeJob,
    runJob: state.runJob,
    loadRuns: state.loadRuns,
  }),
}));

vi.mock("@/contexts/ProjectContext", () => {
  const project = { id: "project-one", name: "Client Launch", avatar: { kind: "initials" } };
  return {
    useProject: () => ({
      enabled: true,
      ready: true,
      allProjects: state.allProjects,
      scopeProjectId: state.allProjects ? undefined : project.id,
      selectedProject: state.allProjects ? null : project,
      selectedProjectId: project.id,
      lastProjectId: project.id,
      requireProjectId: () => (state.allProjects ? null : project.id),
      projects: [project],
      loading: false,
    }),
  };
});

vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectLinks: () => null,
  isEntityInProject: () => true,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ status: "connected" }) }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Clawd" }],
}));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "00000000-0000-0000-0000-000000000000",
  DEFAULT_PROJECT_NAME: "Default Project",
  getEntityProjectIds: vi.fn(async () => state.projectIds),
  reconcileProjectEntities: vi.fn(async () => undefined),
  registerProjectEntityCreated: vi.fn(async () => undefined),
  registerProjectEntityDeleted: vi.fn(async () => undefined),
}));
vi.mock("@/contexts/PageSubtitleContext", () => ({ usePageSubtitle: vi.fn() }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
}));
vi.mock("@/components/cron/FlowTriggersSection", () => ({ default: () => null }));
vi.mock("@/components/cron/CronJobForm", () => ({
  default: ({ editingJob, initialTab }: { editingJob: { id: string } | null; initialTab?: string }) => (
    <div role="dialog" aria-label="Scheduled job form">Editing {editingJob?.id} on {initialTab}</div>
  ),
}));
vi.mock("@/components/RowActionsMenu", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/RowActionsMenu")>();
  return { ...actual, RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</> };
});

import CronJobs from "@/pages/CronJobs";

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

function job(id: string, name: string, overrides: Partial<CronJob> = {}, jobState: CronJob["state"] = {}): CronJob {
  return {
    id,
    name,
    enabled: true,
    agentId: "main",
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 7 * * *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Summarise the night" },
    ...overrides,
    state: jobState,
  };
}

function run(jobId: string, ts: number, status: CronRunLogEntry["status"], extra: Partial<CronRunLogEntry> = {}): CronRunLogEntry {
  return { jobId, ts, status, action: "finished", ...extra };
}

function Probe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function renderAt(path: string) {
  return render(
    <TooltipProvider delayDuration={0}>
      <MemoryRouter initialEntries={[path]}>
        <Probe />
        <Routes>
          <Route path="/cron" element={<CronJobs />} />
          <Route path="/cron/:jobId" element={<CronJobs />} />
          <Route path="/cron/:jobId/:runTs" element={<CronJobs />} />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

async function openMenu(trigger: HTMLElement) {
  await act(async () => {
    fireEvent.keyDown(trigger, { key: "Enter", code: "Enter" });
    await Promise.resolve();
  });
}

beforeEach(() => {
  state.allProjects = false;
  state.projectIds = ["project-one"];
  state.jobs = [
    job("brief", "Morning briefing", {}, { lastRunStatus: "ok", lastRunAtMs: NOW - 3 * 60 * MIN, nextRunAtMs: NOW + 10 * MIN }),
    job("sweep", "Inbox sweep", {}, {
      lastRunStatus: "error",
      consecutiveErrors: 3,
      lastError: "Mailbox locked",
      lastRunAtMs: NOW - 30 * MIN,
      nextRunAtMs: NOW + 50 * MIN,
    }),
    job("tidy", "Quarterly tidy-up", { enabled: false }, { lastRunStatus: "ok" }),
  ];
  state.runs = [
    run("sweep", NOW - 30 * MIN, "error", { error: "Mailbox locked", jobName: "Inbox sweep" }),
    run("brief", NOW - 3 * 60 * MIN, "ok", { summary: "All quiet", jobName: "Morning briefing" }),
    run("sweep", NOW - 90 * MIN, "ok", { jobName: "Inbox sweep" }),
    run("brief", NOW - 27 * 60 * MIN, "error", { jobName: "Morning briefing" }),
  ];
  state.loadJobs.mockReset();
  state.loadStatus.mockReset();
  state.updateJob.mockReset().mockResolvedValue(null);
  state.removeJob.mockReset().mockResolvedValue(true);
  state.runJob.mockReset().mockResolvedValue(true);
  state.loadRuns.mockReset().mockImplementation(async (params: { id?: string; limit?: number; offset?: number }) => {
    const entries = state.runs.filter((entry) => !params.id || entry.jobId === params.id);
    const offset = params.offset ?? 0;
    const page = entries.slice(offset, offset + (params.limit ?? 20));
    return { entries: page, total: entries.length, offset, limit: params.limit ?? 20, hasMore: offset + page.length < entries.length };
  });
});

describe("the Scheduled list", () => {
  it("groups needs attention, up next and paused, with each job's strip and next run", async () => {
    renderAt("/cron");

    const table = screen.getByRole("list", { name: "Scheduled jobs" });
    const labels = within(table).getAllByText(/^(Running now|Needs attention|Up next|Paused)$/).map((node) => node.textContent);
    expect(labels).toEqual(["Needs attention", "Up next", "Paused"]);

    const sweep = table.querySelector('[data-job-id="sweep"]') as HTMLElement;
    expect(within(sweep).getByText("Failed 3 times in a row")).toBeInTheDocument();
    expect(within(sweep).getByText("Mailbox locked")).toBeInTheDocument();
    // The clock is in the test machine's locale, so only its digits are pinned.
    expect(within(sweep).getByText(/^Every day at 07:00/)).toBeInTheDocument();
    expect(within(sweep).getByRole("link", { name: "Inbox sweep" })).toHaveAttribute("href", "/cron/sweep");
    expect(await within(sweep).findByRole("img", { name: "Recent runs of Inbox sweep: Last 2 runs: 1 done, 1 failed" }))
      .toBeInTheDocument();
    expect(state.loadRuns).toHaveBeenCalledWith({ scope: "all", limit: 200 });

    const brief = table.querySelector('[data-job-id="brief"]') as HTMLElement;
    expect(within(brief).getByText("in 10m")).toBeInTheDocument();
    expect(within(brief).getByText("Done")).toBeInTheDocument();
    expect(screen.getByText("Next:", { exact: false })).toHaveTextContent("Next: Morning briefing in 10m");

    // Paused folds behind its label; the count is on it.
    expect(screen.queryByText("Quarterly tidy-up")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Paused 1" }));
    expect(screen.getByText("Quarterly tidy-up")).toBeInTheDocument();
  });

  it("reads the status filter from the URL and writes it back", () => {
    renderAt("/cron?status=paused");

    expect(screen.getByText("Quarterly tidy-up")).toBeInTheDocument();
    const table = screen.getByRole("list", { name: "Scheduled jobs" });
    expect(within(table).queryByText("Morning briefing")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Paused 1" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveTextContent("Paused");
  });

  it("runs, pauses and resumes from the row", async () => {
    renderAt("/cron");

    fireEvent.click(screen.getByRole("button", { name: "Run Morning briefing now" }));
    await waitFor(() => expect(state.runJob).toHaveBeenCalledWith("brief"));

    fireEvent.click(screen.getByRole("switch", { name: "Pause Inbox sweep" }));
    await waitFor(() => expect(state.updateJob).toHaveBeenCalledWith("sweep", { enabled: false }));
  });

  it("lists the scope's recent runs, each opening its job's page at that run", async () => {
    renderAt("/cron");

    const recent = await screen.findByRole("list", { name: "Recent runs" });
    const links = await within(recent).findAllByRole("link", { name: "Inbox sweep" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      `/cron/sweep/${NOW - 30 * MIN}`,
      `/cron/sweep/${NOW - 90 * MIN}`,
    ]);
  });

  it("shows a pulsing dot with no moving bar on a scheduled job's first run, and keeps the estimated bar with a previous run", () => {
    state.jobs = [
      job("first-run", "Check supplier prices", {}, { runningAtMs: NOW - 30_000 }),
      job("timed-run", "Morning order summary", {}, { runningAtMs: NOW - 60_000, lastDurationMs: 300_000 }),
    ];
    renderAt("/cron");

    const table = screen.getByRole("list", { name: "Scheduled jobs" });
    const first = table.querySelector('[data-job-id="first-run"]') as HTMLElement;
    expect(within(first).getByText("Working")).toBeInTheDocument();
    expect(first.querySelector("[data-busy-dot]")).not.toBeNull();
    expect(first.querySelector(".indeterminate-bar")).toBeNull();
    expect(within(first).queryByRole("progressbar")).not.toBeInTheDocument();

    const timed = table.querySelector('[data-job-id="timed-run"]') as HTMLElement;
    expect(timed.querySelector("[data-busy-dot]")).toBeNull();
    expect(within(timed).getByRole("progressbar", { name: "Morning order summary" })).toBeInTheDocument();
  });
});

describe("a scheduled job's page", () => {
  it("shows the job's facts, what it does, its agent and its projects", async () => {
    renderAt("/cron/brief");

    expect(screen.getByRole("heading", { level: 1, name: "Morning briefing" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to Scheduled" })).toBeInTheDocument();
    const facts = screen.getByRole("region", { name: "At a glance" });
    expect(within(facts).getByText("in 10m")).toBeInTheDocument();
    expect(within(facts).getByText(/^Every day at 07:00/)).toBeInTheDocument();
    expect(within(facts).getByText("0 7 * * * · Europe/London")).toBeInTheDocument();
    expect(await within(facts).findByText("1 of the last 2 failed")).toBeInTheDocument();

    expect(screen.getByText("Summarise the night")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Clawd" })).toHaveAttribute("href", "/agents/main");
    expect(await screen.findByText("Client Launch")).toBeInTheDocument();
    expect(screen.getByText("Its own session each run")).toBeInTheDocument();
  });

  it("runs, pauses and edits from the header, and deletes back to the list", async () => {
    renderAt("/cron/brief");

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(state.runJob).toHaveBeenCalledWith("brief"));
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(state.updateJob).toHaveBeenCalledWith("brief", { enabled: false }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("dialog", { name: "Scheduled job form" })).toHaveTextContent("Editing brief on details");

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByRole("dialog", { name: "Scheduled job form" })).toHaveTextContent("Editing brief on projects");

    await openMenu(screen.getByRole("button", { name: "More actions for Morning briefing" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(state.removeJob).toHaveBeenCalledWith("brief"));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/cron$/));
  });

  it("warns when the job is failing and links to the failed run", async () => {
    renderAt("/cron/sweep");

    expect(screen.getByText("Needs attention")).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Failed 3 times in a row");
    expect(alert).toHaveTextContent("Mailbox locked");
    expect(await within(alert).findByRole("link", { name: "Open the run" }))
      .toHaveAttribute("href", `/cron/sweep/${NOW - 30 * MIN}`);
  });

  it("opens the deep-linked run", async () => {
    renderAt(`/cron/brief/${NOW - 3 * 60 * MIN}`);

    const runs = await screen.findByRole("list", { name: "Runs" });
    const opened = await within(runs).findByRole("button", { name: "Done" });
    await waitFor(() => expect(opened).toHaveAttribute("aria-expanded", "true"));
    expect(within(runs).getByText("All quiet", { selector: "p" })).toBeInTheDocument();
  });

  it("names the scope when the job is not in it", () => {
    renderAt("/cron/missing");

    expect(screen.getByText(/This scheduled job is not in Client Launch, or it has been deleted\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run now" })).not.toBeInTheDocument();
  });

  it("shows a pulsing dot with no moving bar on a job's own page during its first run, and keeps the estimated bar with an earlier run", () => {
    state.jobs = [
      job("first-run", "Check supplier prices", {}, { runningAtMs: NOW - 30_000 }),
      job("timed-run", "Morning order summary", {}, { runningAtMs: NOW - 60_000, lastDurationMs: 300_000 }),
    ];

    const firstRender = renderAt("/cron/first-run");
    const firstFacts = screen.getByRole("region", { name: "At a glance" });
    expect(within(firstFacts).getByText("Running now")).toBeInTheDocument();
    expect(within(firstFacts).getByText("Working")).toBeInTheDocument();
    expect(firstFacts.querySelector("[data-busy-dot]")).not.toBeNull();
    expect(firstFacts.querySelector(".indeterminate-bar")).toBeNull();
    expect(within(firstFacts).queryByRole("progressbar")).not.toBeInTheDocument();
    firstRender.unmount();

    renderAt("/cron/timed-run");
    const timedFacts = screen.getByRole("region", { name: "At a glance" });
    expect(timedFacts.querySelector("[data-busy-dot]")).toBeNull();
    expect(within(timedFacts).getByRole("progressbar", { name: "Morning order summary" })).toBeInTheDocument();
  });
});
