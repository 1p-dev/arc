/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AutomationsFeed } from "@/hooks/useAutomationsFeed";
import type { ActiveAgentConversation, TurnQueueInfo } from "@/hooks/useActiveAgentConversations";
import type { AutomationCard } from "@/lib/automations";
import type { FinishedRun } from "@/components/dashboard/run-rows";

const state = vi.hoisted(() => ({
  conversations: [] as ActiveAgentConversation[],
  queue: null as TurnQueueInfo | null,
  agentsLoading: false,
  agents: [] as Array<Record<string, unknown>>,
  finished: [] as FinishedRun[],
  recentCapped: false,
  recentTotalAvailable: null as number | null,
  stopConversation: vi.fn(async () => undefined),
  cancelJob: vi.fn(async () => ({ ok: true as const })),
}));

vi.mock("@/hooks/useActiveAgentConversations", () => ({
  useActiveAgentConversations: () => ({
    conversations: state.conversations,
    queue: state.queue,
    resources: null,
    loading: state.agentsLoading,
    error: null,
    stoppingSessionKey: null,
    pausingQueue: false,
    refresh: vi.fn(),
    stopConversation: state.stopConversation,
    setQueuePaused: vi.fn(),
  }),
}));
vi.mock("@/hooks/useRecentRuns", () => ({
  useRecentRuns: () => ({
    runs: state.finished,
    loading: false,
    capped: state.recentCapped,
    totalAvailable: state.recentTotalAvailable,
  }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: state.agents }, loading: false, error: null }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ cancelJob: state.cancelJob }),
}));
vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: () => undefined,
}));

import { RunList } from "@/components/dashboard/RunList";
import { RunTable } from "@/components/dashboard/RunTable";
import { FlowRunRows } from "@/pages/flows/FlowRunRows";
import type { FlowRun } from "@flowdown/types.js";

const NOW = Date.now();

function card(overrides: Partial<AutomationCard>): AutomationCard {
  return {
    id: "job:j1",
    kind: "job",
    bucket: "active",
    stateKey: "working",
    title: "Lisbon trip",
    statusLabel: "Running",
    statusTone: "running",
    createdAtMs: NOW - 60_000,
    startedAtMs: NOW - 60_000,
    agentIds: ["wanda"],
    href: "/jobs/j1",
    sourceId: "j1",
    progress: { done: 4, total: 9, unit: "tasks", current: "Compare hotels" },
    ...overrides,
  };
}

function conversation(sessionKey: string, title: string, projectId = "p1"): ActiveAgentConversation {
  return {
    sessionKey,
    sessionId: sessionKey,
    agentId: /^agent:([^:]+):/.exec(sessionKey)?.[1] ?? "mai",
    projectId,
    startedAt: NOW - 30_000,
    runs: [],
    session: { title } as ActiveAgentConversation["session"],
    latestLine: null,
    liveText: "Searching the web",
    liveUpdatedAt: NOW,
  };
}

function feed(cards: AutomationCard[]): AutomationsFeed {
  return { cards, loading: false, hasMore: false, loadingMore: false, loadMore: vi.fn(), armedCronCount: 0 };
}

function renderRunning(cards: AutomationCard[], projectId: string | undefined = undefined, search = "") {
  return render(
    <MemoryRouter initialEntries={[`/dashboard${search}`]}>
      <RunList feed={feed(cards)} scope={{ ready: true, projectId, allProjects: false }} />
    </MemoryRouter>,
  );
}

/** The run rows' titles in list order; group labels and empty lines have no link. */
function rowNames(): string[] {
  const list = screen.getByRole("list", { name: "Running and recent" });
  return within(list)
    .getAllByRole("listitem")
    .flatMap((item) => within(item).queryAllByRole("link").slice(0, 1))
    .map((link) => link.textContent ?? "");
}

function finished(overrides: Partial<FinishedRun>): FinishedRun {
  return {
    id: "job:done",
    kind: "job",
    title: "October report",
    href: "/jobs/done",
    outcome: "done",
    endedAtMs: NOW - 3_600_000,
    durationMs: 600_000,
    ...overrides,
  };
}

beforeEach(() => {
  state.conversations = [];
  state.queue = null;
  state.agentsLoading = false;
  state.finished = [];
  state.recentCapped = false;
  state.recentTotalAvailable = null;
  state.agents = [{ id: "mai", name: "Mai" }, { id: "wanda", name: "Wanda" }, { id: "peer", name: "Planner", executionKind: "a2a" }];
  state.stopConversation.mockClear();
  state.cancelJob.mockClear();
});
afterEach(cleanup);

describe("Running and recent", () => {
  it("lists agents, jobs and the queue in one table, waiting work first and the queue last", () => {
    state.conversations = [
      conversation("agent:mai:main", "Weekly meal plan"),
      // A job worker and a scheduled run are drawn by their own rows.
      conversation("agent:main:subagent:job-j1-r1", "Worker turn"),
      conversation("agent:mai:cron:triage:run:1", "Cron turn"),
    ];
    state.queue = {
      budget: 2, reservedInteractive: 0, executing: { total: 2, interactive: 1, background: 1 }, backgroundHeld: false, holds: [],
      waiting: [{ class: "interactive", sessionKey: "agent:mai:other", enqueuedAtMs: NOW, position: 1 }],
    };
    renderRunning([
      card({}),
      card({ id: "job:j2", title: "November calendar", stateKey: "needs_input", sourceId: "j2", href: "/jobs/j2" }),
    ]);

    expect(rowNames()).toEqual(["November calendar", "Weekly meal plan", "Lisbon trip", "Waiting to start"]);
    expect(screen.getByText("3 running · 1 queued")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Lisbon trip" })).toHaveAttribute("aria-valuetext", "4 / 9 tasks");
    expect(screen.queryByRole("progressbar", { name: "Weekly meal plan" })).not.toBeInTheDocument();
    const agentRow = screen.getByRole("link", { name: "Weekly meal plan" }).closest("li") as HTMLElement;
    expect(within(agentRow).getByText("Working")).toBeInTheDocument();
    const dot = agentRow.querySelector("[data-busy-dot]") as HTMLElement | null;
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute("aria-hidden", "true");
    expect(dot).toHaveClass("rounded-full", "[corner-shape:round]", "animate-pulse", "motion-reduce:animate-none");
    expect(screen.getByRole("progressbar", { name: "Waiting to start" })).toHaveAttribute("aria-valuetext", "Queued");
    expect(screen.getByText("Searching the web")).toBeInTheDocument();
    expect(screen.queryByText("Worker turn")).not.toBeInTheDocument();
  });

  it("filters by kind from the URL the Kind dropdown writes", () => {
    state.conversations = [conversation("agent:mai:main", "Weekly meal plan")];
    const cards = [card({}), card({ id: "cron:triage", kind: "cron", title: "Email triage", sourceId: "triage", progress: undefined })];
    renderRunning(cards, undefined, "?kind=job");
    expect(screen.getByRole("combobox", { name: "Kind" })).toHaveTextContent("Jobs");
    expect(rowNames()).toEqual(["Lisbon trip"]);
    cleanup();

    renderRunning(cards, undefined, "?kind=flow");
    expect(screen.getByText("Nothing of this kind is running.")).toBeInTheDocument();
    expect(screen.getByText("Nothing finished in the last 24 hours.")).toBeInTheDocument();
  });

  it("follows the project scope for agent conversations", () => {
    state.conversations = [conversation("agent:mai:main", "In scope", "p1"), conversation("agent:mai:other", "Elsewhere", "p2")];
    renderRunning([], "p1");
    expect(rowNames()).toEqual(["In scope"]);
  });

  it("stops an agent's run and asks before stopping a job", async () => {
    state.conversations = [conversation("agent:mai:main", "Weekly meal plan")];
    renderRunning([card({})]);

    fireEvent.click(screen.getByRole("button", { name: "Stop Weekly meal plan" }));
    expect(state.stopConversation).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:mai:main" }));

    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Stop Lisbon trip" }));
    expect(confirm).toHaveBeenCalled();
    expect(state.cancelJob).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("offers no stop on rows it cannot stop from here", () => {
    renderRunning([card({ id: "flow:r1", kind: "flow", title: "Invoice intake", sourceId: "invoice", progress: { done: 2, unit: "steps" } })]);
    expect(screen.queryByRole("button", { name: /^Stop/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("progressbar", { name: "Invoice intake" })).not.toBeInTheDocument();
    const flowRow = screen.getByRole("link", { name: "Invoice intake" }).closest("li") as HTMLElement;
    expect(within(flowRow).getByText("2 steps done")).toBeInTheDocument();
    expect(flowRow.querySelector("[data-busy-dot]")).not.toBeNull();
  });

  it("draws a dot with no bar for jobs without a total, and keeps bars for counted, timed, overrun and queued rows", () => {
    state.queue = {
      budget: 2, reservedInteractive: 0, executing: { total: 1, interactive: 1, background: 0 }, backgroundHeld: false, holds: [],
      waiting: [{ class: "interactive", sessionKey: "agent:mai:queued", enqueuedAtMs: NOW, position: 1 }],
    };
    renderRunning([
      card({ id: "job:no-total", title: "Unplanned job", progress: undefined }),
      card({ id: "job:zero-total", title: "Zero-task job", progress: { done: 0, total: 0, unit: "tasks" } }),
      card({ id: "job:counted", title: "Counted job", progress: { done: 3, total: 10, unit: "tasks" } }),
      card({ id: "cron:timed", kind: "cron", title: "Timed schedule", startedAtMs: NOW - 30_000, progress: { typicalMs: 120_000 } }),
      card({ id: "cron:overrun", kind: "cron", title: "Late schedule", startedAtMs: NOW - 180_000, progress: { typicalMs: 120_000 } }),
    ]);

    for (const name of ["Unplanned job", "Zero-task job"]) {
      expect(screen.queryByRole("progressbar", { name })).not.toBeInTheDocument();
      const row = screen.getByRole("link", { name }).closest("li") as HTMLElement;
      expect(within(row).getByText("Working")).toBeInTheDocument();
      expect(row.querySelector("[data-busy-dot]")).not.toBeNull();
      expect(within(row).queryByText("No message to show")).not.toBeInTheDocument();
    }

    expect(screen.getByRole("progressbar", { name: "Counted job" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Timed schedule" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Late schedule" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Waiting to start" })).toBeInTheDocument();
  });

  it("shows No message to show for an agent only once its preview has answered", () => {
    state.conversations = [
      { ...conversation("agent:mai:loading", "Still loading"), liveText: null, latestLine: null, previewLoaded: false },
      { ...conversation("agent:mai:empty", "Empty chat"), liveText: null, latestLine: null, previewLoaded: true },
    ];
    renderRunning([card({ id: "job:empty", title: "Quiet job", progress: undefined })]);

    const loadingRow = screen.getByRole("link", { name: "Still loading" }).closest("li") as HTMLElement;
    expect(within(loadingRow).queryByText("No message to show")).not.toBeInTheDocument();

    const emptyRow = screen.getByRole("link", { name: "Empty chat" }).closest("li") as HTMLElement;
    expect(within(emptyRow).getByText("No message to show")).toBeInTheDocument();

    const jobRow = screen.getByRole("link", { name: "Quiet job" }).closest("li") as HTMLElement;
    expect(within(jobRow).queryByText("No message to show")).not.toBeInTheDocument();
  });

  it("marks an agent that runs elsewhere", () => {
    state.conversations = [conversation("agent:peer:main", "Shared planning")];
    renderRunning([]);
    expect(document.querySelectorAll("[data-remote-agent-badge]")).toHaveLength(1);
  });

  it("puts running work above the last 24 hours in the one list", () => {
    state.finished = [
      finished({}),
      finished({ id: "job:failed", title: "Porto weekend", outcome: "failed", endedAtMs: NOW - 600_000, progress: { done: 5, total: 8, unit: "tasks" } }),
    ];
    renderRunning([card({})]);

    expect(rowNames()).toEqual(["Lisbon trip", "October report", "Porto weekend"]);
    const labels = within(screen.getByRole("list", { name: "Running and recent" })).getAllByRole("listitem").map((item) => item.textContent ?? "");
    expect(labels.findIndex((text) => text.startsWith("Running now"))).toBeLessThan(labels.findIndex((text) => text.startsWith("Last 24 hours")));
    expect(screen.getByRole("progressbar", { name: "Porto weekend" })).toHaveAttribute("aria-valuetext", "Failed · 5 / 8");
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveTextContent("All statuses");
    expect(screen.getByRole("combobox", { name: "Kind" })).toHaveTextContent("All kinds");
  });

  it("splits by status: Active is the running group, Failed holds failed and stopped history", () => {
    state.finished = [
      finished({}),
      finished({ id: "job:failed", title: "Porto weekend", outcome: "failed" }),
      finished({ id: "flow:stopped", kind: "flow", title: "Publish post", outcome: "stopped" }),
    ];
    renderRunning([card({})], undefined, "?status=failed");
    expect(rowNames()).toEqual(["Porto weekend", "Publish post"]);
    expect(screen.queryByText("Running now")).not.toBeInTheDocument();
    cleanup();

    renderRunning([card({})], undefined, "?status=active");
    expect(rowNames()).toEqual(["Lisbon trip"]);
    expect(screen.queryByText("Last 24 hours")).not.toBeInTheDocument();
    cleanup();

    renderRunning([card({})], undefined, "?status=completed");
    expect(rowNames()).toEqual(["October report"]);
  });

  it("falls back to everything for a status it does not know", () => {
    state.finished = [finished({})];
    renderRunning([card({})], undefined, "?status=nonsense");
    expect(rowNames()).toEqual(["Lisbon trip", "October report"]);
  });

  it("shows the first ten finished rows, then the rest on request", () => {
    state.finished = Array.from({ length: 13 }, (_, index) => finished({ id: `job:${index}`, title: `Run ${index}`, endedAtMs: NOW - (index + 1) * 60_000 }));
    renderRunning([]);

    expect(rowNames()).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: /Show 3 more/ }));
    expect(rowNames()).toHaveLength(13);
  });

  it("says plainly when nothing is running and nothing finished", () => {
    renderRunning([]);
    expect(screen.getByText("Nothing is running right now.")).toBeInTheDocument();
    expect(screen.getByText("Nothing finished in the last 24 hours.")).toBeInTheDocument();
  });

  it("draws the table borderless with opaque fills under text (ruling 4)", () => {
    renderRunning([card({})]);
    const list = screen.getByRole("list", { name: "Running and recent" });
    const table = list.parentElement as HTMLElement;
    expect(table).toHaveClass("rounded-2xl", "bg-card", "shadow-surface");
    expect(table.className).not.toMatch(/\bborder\b|border-border/);
    for (const item of within(list).getAllByRole("listitem")) {
      // A translucent fill (`bg-muted/30`) under text is what ruling 4 forbids.
      expect(item.className).not.toMatch(/bg-muted\/\d/);
    }
  });

  it("has no column headings: the Running now group row heads the table", () => {
    renderRunning([card({})]);
    const list = screen.getByRole("list", { name: "Running and recent" });
    const table = list.parentElement as HTMLElement;
    expect(table.firstElementChild).toBe(list);
    expect(within(table).queryByText("Progress")).not.toBeInTheDocument();
    expect(within(list).getAllByRole("listitem")[0]).toHaveTextContent(/^Running now/);
  });

  it("still draws a heading row for a table that asks for one", () => {
    render(
      <RunTable label="Runs" columns={{ progress: "Progress", time: "Duration", when: "Finished" }}>
        <li>row</li>
      </RunTable>,
    );
    const table = screen.getByRole("list", { name: "Runs" }).parentElement as HTMLElement;
    expect(within(table).getByText("Duration")).toBeInTheDocument();
    expect(table.firstElementChild).not.toBe(screen.getByRole("list", { name: "Runs" }));
  });

  it("switches the filter bar and run rows on container width rather than viewport breakpoints", () => {
    renderRunning([card({})]);
    const section = screen.getByRole("heading", { name: "Running and recent" }).closest("section") as HTMLElement;
    expect(section).toHaveClass("[container-type:inline-size]", "[container-name:dashboard-runs]");
    const table = screen.getByRole("list", { name: "Running and recent" }).parentElement as HTMLElement;
    expect(table).toHaveClass("[container-type:inline-size]", "[container-name:run-table]");

    const allClasses = [section, ...section.querySelectorAll("[class]")].flatMap((el) =>
      (el.getAttribute("class") ?? "").split(/\s+/),
    );
    expect(allClasses.filter((cls) => /^(sm|md|lg|xl):/.test(cls))).toEqual([]);
  });

  it("keeps showing Loading instead of a false empty state while active agents are still loading", () => {
    state.agentsLoading = true;
    renderRunning([]);
    expect(screen.getByText("Loading")).toBeInTheDocument();
    expect(screen.queryByText("Nothing is running right now.")).not.toBeInTheDocument();
  });

  it("states when the Last 24 hours list is capped at the most recent page", () => {
    state.finished = Array.from({ length: 200 }, (_, i) =>
      finished({ id: `cron:${i}`, kind: "cron", title: `Timer ${i}`, endedAtMs: NOW - (i + 1) * 60_000 }),
    );
    state.recentCapped = true;
    state.recentTotalAvailable = 8745;
    renderRunning([]);
    expect(screen.getByText(/200 most recent of 8,745/)).toBeInTheDocument();
    cleanup();

    state.recentTotalAvailable = null;
    renderRunning([]);
    expect(screen.getByText(/200\+ runs/)).toBeInTheDocument();
  });

  it("draws a pulsing dot with no moving bar in FlowRunRows for a running flow", () => {
    const runningFlow = {
      id: "run-live",
      flowName: "Order follow-up",
      flowPath: "/flows/order-follow-up/FLOW.md",
      status: "running",
      currentStep: "Write the thank-you note",
      waitState: null,
      agentId: "mai",
      startedAt: new Date(NOW - 45_000).toISOString(),
      completedAt: null,
      steps: {
        a: { name: "a", status: "completed", attempts: 1 },
        b: { name: "b", status: "running", attempts: 1 },
      },
    } as unknown as FlowRun;
    render(
      <MemoryRouter>
        <RunTable label="Flow runs">
          <FlowRunRows runs={[runningFlow]} asks={new Map()} titleOf={(run) => run.flowName} />
        </RunTable>
      </MemoryRouter>,
    );
    const row = screen.getByRole("link", { name: "Order follow-up" }).closest("li") as HTMLElement;
    expect(within(row).getByText("1 steps done")).toBeInTheDocument();
    expect(row.querySelector("[data-busy-dot]")).not.toBeNull();
    expect(row.querySelector(".indeterminate-bar")).toBeNull();
    expect(within(row).queryByRole("progressbar")).not.toBeInTheDocument();
  });
});
