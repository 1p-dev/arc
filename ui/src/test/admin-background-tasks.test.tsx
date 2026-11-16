/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import * as api from "@/gateway/maintenanceTasksApi";
import type { MaintenanceTask, MaintenanceTasksList, MaintenanceTaskTimings } from "@/gateway/maintenanceTasksApi";
import {
  BACKGROUND_TASKS_POLL_MS,
  formatEvery,
  formatRunDuration,
  formatShare,
  lastRunText,
  nextRunText,
  NOT_PAUSABLE_REASON,
  rowControls,
  runningForText,
  schedulerCountsText,
  timingsText,
  windowLabel,
  windowSummaryText,
} from "@/pages/admin/background-tasks/model";

/**
 * Admin > Installation > Background Tasks (#69): one row per maintenance task
 * with Pause, Resume and Run now, and one row for the scheduler. The rows come
 * from `maintenance.tasks.list`, whose shape is the runtime's contract in
 * runtime/src/gateway/maintenance-tasks.ts.
 */

const state = vi.hoisted(() => ({
  gateway: {
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
  },
  toast: { success: vi.fn(), error: vi.fn() },
  status: "connected" as string,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.status, error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminBackgroundTasks from "@/pages/admin/AdminBackgroundTasks";

const NOW = Date.UTC(2026, 9, 17, 12, 0, 0);

function timings(overrides: Partial<MaintenanceTaskTimings> = {}): MaintenanceTaskTimings {
  return { runs: 0, failures: 0, totalMs: 0, averageMs: null, longestMs: null, syncMs: 0, longestSyncMs: null, ...overrides };
}

function task(name: string, overrides: Partial<MaintenanceTask> = {}): MaintenanceTask {
  return {
    name,
    label: name,
    description: `What ${name} does.`,
    intervalMs: 60_000,
    pausable: true,
    status: "waiting",
    pausedAt: null,
    runningSince: null,
    runningLong: false,
    runNowRequestedAt: null,
    nextDueAt: NOW + 90_000,
    lastRun: { startedAt: NOW - 3 * 60_000, durationMs: 120, result: "ok" },
    lastFailure: null,
    thisHour: timings({ runs: 4, totalMs: 480, averageMs: 120, longestMs: 200, syncMs: 40, longestSyncMs: 15 }),
    sinceStart: timings({ runs: 40, failures: 1, totalMs: 5_000, averageMs: 125, longestMs: 2_100, syncMs: 400, longestSyncMs: 90 }),
    ...overrides,
  };
}

const TASKS = (): MaintenanceTask[] => [
  task("media-cleanup", { label: "Media cleanup", description: "Deletes media files past their keep time." }),
  task("gateway-health-refresh", {
    label: "Channel health check",
    description: "Probes every connected channel account.",
    pausable: false,
    intervalMs: 60_000,
  }),
  task("chat-index-orphan-sweep", {
    label: "Chat index sweep",
    status: "running-long",
    runningSince: NOW - 45_000,
    runningLong: true,
    nextDueAt: null,
    lastFailure: { at: NOW - 10 * 60_000, message: "SQLITE_BUSY: database is locked" },
  }),
  task("usage-retention-prune", {
    label: "Usage retention prune",
    status: "paused",
    pausedAt: NOW - 60_000,
    nextDueAt: null,
    intervalMs: 60 * 60_000,
  }),
];

function list(tasks: MaintenanceTask[] = TASKS()): MaintenanceTasksList {
  return {
    startedAt: NOW - 2 * 60 * 60_000,
    hourStartedAt: NOW - 30 * 60_000,
    stopped: false,
    generatedAt: NOW,
    tasks,
    summary: {
      thisHour: { windowMs: 30 * 60_000, runs: 16, failures: 0, totalMs: 1_920, syncMs: 160, syncShare: 160 / (30 * 60_000) },
      sinceStart: { windowMs: 2 * 60 * 60_000, runs: 160, failures: 4, totalMs: 20_000, syncMs: 1_600, syncShare: 0.0002 },
      tasks: tasks.length,
      running: 1,
      runningLong: 1,
      paused: 1,
    },
  };
}

/**
 * A runtime holding the tasks: the list reflects every control that took
 * effect, so the read the page makes after each control agrees with it.
 */
function serve(
  reply: { ok: true; payload: MaintenanceTasksList } | { ok: false; error: unknown },
  controls: Record<
    string,
    (current: MaintenanceTask) => MaintenanceTask | { refuse: unknown; standing?: MaintenanceTask }
  > = {},
) {
  let tasks = reply.ok ? reply.payload.tasks : [];
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "maintenance.tasks.list") {
      return reply.ok ? { ok: true, payload: { ...reply.payload, tasks } } : reply;
    }
    const control = controls[method];
    const current = tasks.find((row) => row.name === params?.name);
    if (!control || !current) {
      return { ok: false, error: { code: "INVALID_REQUEST", message: `unexpected ${method}` } };
    }
    const outcome = control(current);
    const changed = "refuse" in outcome ? outcome.standing : outcome;
    if (changed) tasks = tasks.map((row) => (row.name === changed.name ? changed : row));
    return "refuse" in outcome ? { ok: false, error: outcome.refuse } : { ok: true, payload: { task: outcome } };
  });
}

const page = () => (
  <MemoryRouter initialEntries={["/admin/background-tasks"]}>
    <AdminBackgroundTasks />
  </MemoryRouter>
);

function renderPage() {
  return render(page());
}

/** How many times the page has read the list. */
function listReads(): number {
  return state.gateway.request.mock.calls.filter(([method]) => method === "maintenance.tasks.list").length;
}

/** The arguments of the page's latest `useVisiblePolling` call: the refresh, whether it is on, and how often. */
function lastPoll(): Parameters<typeof useVisiblePolling> {
  const call = vi.mocked(useVisiblePolling).mock.calls.at(-1);
  if (!call) throw new Error("the page never called useVisiblePolling");
  return call;
}

const UNAVAILABLE = {
  ok: false,
  error: {
    code: "UNAVAILABLE",
    message: "Background tasks are not available here.",
    details: { reason: "maintenance_tasks_unavailable" },
  },
} as const;

function row(label: string): HTMLElement {
  return screen.getByRole("listitem", { name: label });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state.gateway.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.status = "connected";
  vi.mocked(useVisiblePolling).mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the page's words", () => {
  it("says how often a task runs in words", () => {
    expect(formatEvery(30_000)).toBe("Every 30 seconds");
    expect(formatEvery(67_000)).toBe("Every 67 seconds");
    expect(formatEvery(60_000)).toBe("Every minute");
    expect(formatEvery(5 * 60_000)).toBe("Every 5 minutes");
    expect(formatEvery(60 * 60_000)).toBe("Every hour");
    expect(formatEvery(6 * 60 * 60_000)).toBe("Every 6 hours");
  });

  it("says how long a run took at the precision it earns", () => {
    expect(formatRunDuration(0.4)).toBe("under 1ms");
    expect(formatRunDuration(45)).toBe("45ms");
    expect(formatRunDuration(1_234)).toBe("1.2s");
    expect(formatRunDuration(42_000)).toBe("42s");
    expect(formatRunDuration(125_000)).toBe("2m 5s");
    expect(formatRunDuration(3_840_000)).toBe("1h 4m");
  });

  it("never rounds a real share of the time to nothing", () => {
    expect(formatShare(null)).toBe("—");
    expect(formatShare(0)).toBe("0%");
    expect(formatShare(0.00005)).toBe("under 0.1%");
    expect(formatShare(0.0123)).toBe("1.2%");
  });

  it("says when a task runs next, a queued Run now and a pause first", () => {
    expect(nextRunText(task("a", { nextDueAt: NOW + 25_000 }), NOW)).toBe("in 25s");
    expect(nextRunText(task("a", { nextDueAt: NOW + 4 * 60_000 }), NOW)).toBe("in 4m");
    expect(nextRunText(task("a", { nextDueAt: NOW - 1 }), NOW)).toBe("Due now");
    expect(nextRunText(task("a", { nextDueAt: null }), NOW)).toBe("After this run");
    expect(nextRunText(task("a", { pausedAt: NOW, nextDueAt: null }), NOW)).toBe("Not while paused");
    expect(nextRunText(task("a", { pausedAt: NOW, runNowRequestedAt: NOW }), NOW)).toBe("Queued to run next");
  });

  it("reads the last finished run, and a paused task still finishing one", () => {
    expect(lastRunText(task("a"), NOW)).toEqual({ when: "3m ago", duration: "120ms", failed: false });
    expect(lastRunText(task("a", { lastRun: null }), NOW)).toEqual({ when: "Not yet", duration: null, failed: false });
    expect(runningForText(task("a", { runningSince: NOW - 12_000, status: "running" }), NOW)).toBe("for 12s");
    expect(
      runningForText(task("a", { runningSince: NOW - 40_000, runningLong: true, status: "paused", pausedAt: NOW }), NOW),
    ).toBe("finishing a run that has gone on 40s, longer than it should");
  });

  it("prints a window's counts and timings, and no zeros for a window with no runs", () => {
    expect(timingsText(task("a").thisHour)).toBe(
      "4 runs, 0 failed, 480ms total, average 120ms, longest 200ms, longest on the event loop 15ms",
    );
    expect(timingsText(timings())).toBe("No runs");
  });

  // `running` counts every task with a run in flight, the ones running long
  // among them: one task running long is one task, not two.
  it("counts a task running long once, as part of the running ones", () => {
    const counts = (running: number, runningLong: number, paused = 1) =>
      schedulerCountsText({ tasks: 4, running, runningLong, paused });
    expect(counts(1, 1)).toBe("4 tasks: 1 running long, 1 paused");
    expect(counts(2, 1)).toBe("4 tasks: 2 running (1 of them running long), 1 paused");
    expect(counts(1, 0, 0)).toBe("4 tasks: 1 running, 0 paused");
    expect(counts(0, 0, 0)).toBe("4 tasks: 0 running, 0 paused");
    expect(schedulerCountsText({ tasks: 1, running: 0, runningLong: 0, paused: 0 })).toBe("1 task: 0 running, 0 paused");
  });

  // "This hour" is the window since the scheduler's last hourly summary, not
  // the clock hour, and the event loop's share is of the time it has run: two
  // minutes after a roll, 1.2s is 1% of those two minutes, not of an hour.
  it("names each window by the time it covers, and gives the share of that time", () => {
    const window = (windowMs: number, syncMs = 0) => ({
      windowMs,
      runs: 3,
      failures: 0,
      totalMs: 2_000,
      syncMs,
      syncShare: windowMs > 0 ? syncMs / windowMs : null,
    });
    expect(windowLabel(window(2 * 60_000), "hour")).toBe("This hour (the last 2m)");
    expect(windowSummaryText(window(2 * 60_000, 1_200))).toBe(
      "3 runs, 0 failed, 2.0s of maintenance, 1.2s on the event loop (1.0% of that time)",
    );
    expect(windowLabel(window(2_000), "hour")).toBe("This hour (just begun)");
    expect(windowLabel(window(2 * 60 * 60_000 + 4 * 60_000), "start")).toBe("Since start (2h ago)");
    expect(windowLabel(window(1_000), "start")).toBe("Since start (just now)");
  });

  it("offers Resume on a paused task, no Pause on an unpausable one, and holds Run now while it runs", () => {
    expect(rowControls(task("a"))).toEqual({ pause: "pause", runNowDisabledReason: null });
    expect(rowControls(task("a", { pausedAt: NOW })).pause).toBe("resume");
    expect(rowControls(task("a", { pausable: false })).pause).toBeNull();
    expect(rowControls(task("a", { runningSince: NOW })).runNowDisabledReason).toMatch(/running now/);
    expect(rowControls(task("a", { runNowRequestedAt: NOW })).runNowDisabledReason).toMatch(/already queued/);
  });
});

type RuntimeContract = {
  MAINTENANCE_TASK_STATUSES: readonly string[];
  MAINTENANCE_TASK_REFUSALS: readonly string[];
  MAINTENANCE_TASKS_UNAVAILABLE_REASON: string;
  MAINTENANCE_TASKS_LIST_METHOD: string;
  MAINTENANCE_TASKS_PAUSE_METHOD: string;
  MAINTENANCE_TASKS_RESUME_METHOD: string;
  MAINTENANCE_TASKS_RUN_NOW_METHOD: string;
  buildMaintenanceTasksList: (
    snapshot: Pick<MaintenanceTasksList, "startedAt" | "hourStartedAt" | "stopped" | "tasks">,
    now: number,
  ) => MaintenanceTasksList;
};

// The runtime's own module, loaded through import.meta.glob as
// known-ui-routes.test.tsx loads control-ui-routing.ts: it imports nothing, and
// the UI's type-check does not follow a glob.
const CONTRACT_MODULES = import.meta.glob<RuntimeContract>("../../../runtime/src/gateway/maintenance-tasks.ts", {
  eager: true,
});

describe("the UI's copy of the runtime contract", () => {
  const contract = Object.values(CONTRACT_MODULES)[0];

  it("is loaded from the runtime", () => {
    expect(contract).toBeDefined();
  });

  it("has the runtime's statuses, refusals, reason and method names", () => {
    expect(api.MAINTENANCE_TASK_STATUSES).toEqual(contract?.MAINTENANCE_TASK_STATUSES);
    expect(api.MAINTENANCE_TASK_REFUSALS).toEqual(contract?.MAINTENANCE_TASK_REFUSALS);
    expect(api.MAINTENANCE_TASKS_UNAVAILABLE_REASON).toBe(contract?.MAINTENANCE_TASKS_UNAVAILABLE_REASON);
    expect([
      api.MAINTENANCE_TASKS_LIST_METHOD,
      api.MAINTENANCE_TASKS_PAUSE_METHOD,
      api.MAINTENANCE_TASKS_RESUME_METHOD,
      api.MAINTENANCE_TASKS_RUN_NOW_METHOD,
    ]).toEqual([
      contract?.MAINTENANCE_TASKS_LIST_METHOD,
      contract?.MAINTENANCE_TASKS_PAUSE_METHOD,
      contract?.MAINTENANCE_TASKS_RESUME_METHOD,
      contract?.MAINTENANCE_TASKS_RUN_NOW_METHOD,
    ]);
  });
});

// The runtime adds the scheduler row's counts up; the page says them. Four busy
// tasks, one of them paused while it finishes a run, read "3 running (1 of them
// running long), 2 paused" when that task was counted as running and paused.
describe("the scheduler row's counts, as the runtime adds them up", () => {
  const contract = Object.values(CONTRACT_MODULES)[0];

  it("count each task once, by the status its row shows", async () => {
    const busy = [
      task("running", { label: "Running task", status: "running", runningSince: NOW - 2_000, nextDueAt: null }),
      task("running-long", {
        label: "Long task",
        status: "running-long",
        runningSince: NOW - 40_000,
        runningLong: true,
        nextDueAt: null,
      }),
      task("paused-finishing", {
        label: "Paused finishing",
        status: "paused",
        pausedAt: NOW - 1_000,
        runningSince: NOW - 50_000,
        runningLong: true,
        nextDueAt: null,
      }),
      task("paused", { label: "Paused task", status: "paused", pausedAt: NOW - 1_000, nextDueAt: null }),
    ];
    const answer = contract!.buildMaintenanceTasksList(
      { startedAt: NOW - 60 * 60_000, hourStartedAt: NOW - 30 * 60_000, stopped: false, tasks: busy },
      NOW,
    );
    expect(schedulerCountsText(answer.summary)).toBe("4 tasks: 2 running (1 of them running long), 2 paused");

    serve({ ok: true, payload: answer });
    renderPage();
    const scheduler = await waitFor(() => screen.getByRole("region", { name: "Scheduler" }));
    expect(within(scheduler).getByText("4 tasks: 2 running (1 of them running long), 2 paused")).toBeTruthy();
    // The rows say the same: two Running or Running long, two Paused, one of which is finishing a run.
    const words = ["Running task", "Long task", "Paused finishing", "Paused task"].map(
      (label) => within(row(label)).getByText(/^(Waiting|Running|Running long|Paused)$/).textContent,
    );
    expect(words).toEqual(["Running", "Running long", "Paused", "Paused"]);
    expect(within(row("Paused finishing")).getByText(/^finishing a run/)).toBeTruthy();
  });
});

describe("where the page lives", () => {
  it("sits under Installation, after Runtime, with its own route and title", () => {
    const installation = ADMIN_NAV.find((node) => node.key === "admin-instance")?.children ?? [];
    const routes = installation.map((child) => child.to);
    expect(routes.indexOf("/admin/background-tasks")).toBe(routes.indexOf("/admin/gateway") + 1);
    expect(installation.find((child) => child.to === "/admin/background-tasks")?.label).toBe("Tasks");
    expect(readFileSync("src/App.tsx", "utf8")).toContain(
      '<Route path="/admin/background-tasks" element={<AdminBackgroundTasks />} />',
    );
    expect(readFileSync("src/components/Layout.tsx", "utf8")).toContain('"/admin/background-tasks": { title: "Background Tasks"');
  });

  it.each([
    "../runtime/assets/skill-data/player-one-ui/SKILL.md",
    "../runtime/assets/skills/admin-ui-pages/SKILL.md",
    "../runtime/assets/skills/web-ui-pages/SKILL.md",
    "../runtime/assets/skill-data/ui-admin/SKILL.md",
    "../runtime/assets/skills/ui-assistant-sitemap/SKILL.md",
  ])("is named, with its route, in %s", (file) => {
    const text = readFileSync(file, "utf8");
    expect(text).toContain("`/admin/background-tasks`");
    expect(text).toContain("Background Tasks");
  });
});

describe("Background Tasks", () => {
  it("draws one row per task with what it does, how often, its last and next run, status and numbers", async () => {
    serve({ ok: true, payload: list() });
    renderPage();

    const media = await waitFor(() => row("Media cleanup"));
    expect(screen.getByRole("heading", { level: 1, name: "Background Tasks" })).toBeTruthy();
    expect(within(media).getByText("Deletes media files past their keep time.")).toBeTruthy();
    expect(within(media).getByText("Every minute")).toBeTruthy();
    expect(within(media).getByText("3m ago")).toBeTruthy();
    expect(within(media).getByText("OK")).toBeTruthy();
    expect(within(media).getByText("in 2m")).toBeTruthy();
    expect(within(media).getByText("Waiting")).toBeTruthy();
    expect(
      within(media).getByText("4 runs, 0 failed, 480ms total, average 120ms, longest 200ms, longest on the event loop 15ms"),
    ).toBeTruthy();
    expect(within(media).getByRole("button", { name: "Pause Media cleanup" })).toBeTruthy();
    expect(within(media).getByRole("button", { name: "Run now: Media cleanup" })).toBeTruthy();

    const sweep = row("Chat index sweep");
    expect(within(sweep).getByText("Running long")).toBeTruthy();
    expect(within(sweep).getByText("for 45s")).toBeTruthy();
    expect(within(sweep).getByText("SQLITE_BUSY: database is locked")).toBeTruthy();
    expect(within(sweep).getByRole("button", { name: "Run now: Chat index sweep" }).getAttribute("aria-disabled")).toBe("true");

    const prune = row("Usage retention prune");
    expect(within(prune).getByText("Paused")).toBeTruthy();
    expect(within(prune).getByText("Not while paused")).toBeTruthy();
    expect(within(prune).getByRole("button", { name: "Resume Usage retention prune" })).toBeTruthy();
    expect(within(prune).queryByRole("button", { name: "Pause Usage retention prune" })).toBeNull();
  });

  it("gives the health check no Pause, says why, and keeps its Run now", async () => {
    serve({ ok: true, payload: list() });
    renderPage();
    const health = await waitFor(() => row("Channel health check"));
    expect(within(health).queryByRole("button", { name: /^Pause/ })).toBeNull();
    expect(within(health).getByText("Can't be paused")).toBeTruthy();
    const runNow = within(health).getByRole("button", { name: "Run now: Channel health check" });
    expect(runNow.getAttribute("aria-disabled")).toBe("false");
  });

  // The reason used to be a hover title, which keyboard, touch and screen-reader
  // users never get. It is the control's description, so a screen reader says it
  // on focus, and a press (a tap, a click, Enter or Space) shows it under the row's
  // controls and hides it again.
  it("explains on a press why the health check can't be paused, and to a screen reader on focus", async () => {
    serve({ ok: true, payload: list() });
    const { container } = renderPage();
    const health = await waitFor(() => row("Channel health check"));
    const cant = within(health).getByRole("button", { name: "Can't be paused", description: NOT_PAUSABLE_REASON });
    expect(NOT_PAUSABLE_REASON).toBe(
      "Other parts of the runtime depend on this task, so it cannot be paused. Run now still works.",
    );
    expect(cant.getAttribute("aria-expanded")).toBe("false");
    // As tall as the row's buttons, so the same layer reaches 44px under a finger.
    expect(cant.className.split(/\s+/)).toEqual(expect.arrayContaining(["relative", "h-8"]));
    expect(cant.querySelector("[data-touch-reach]")?.getAttribute("aria-hidden")).toBe("true");
    const note = document.getElementById(cant.getAttribute("aria-describedby")!)!;
    expect(health).toContainElement(note);
    expect(note.hidden).toBe(true);

    fireEvent.click(cant);
    expect(cant.getAttribute("aria-expanded")).toBe("true");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe(NOT_PAUSABLE_REASON);
    fireEvent.click(cant);
    expect(note.hidden).toBe(true);
    // Nothing on the page explains itself only in a title.
    expect(container.querySelectorAll("[data-background-tasks-room] [title]")).toHaveLength(0);
  });

  it("says why Run now is held while a run is in flight, on focus and on a press, and sends nothing", async () => {
    serve({ ok: true, payload: list() });
    renderPage();
    const sweep = await waitFor(() => row("Chat index sweep"));
    const runNow = within(sweep).getByRole("button", {
      name: "Run now: Chat index sweep",
      description: "It is running now, and a task never runs twice at once.",
    });
    expect(runNow.getAttribute("aria-disabled")).toBe("true");
    const note = document.getElementById(runNow.getAttribute("aria-describedby")!)!;
    expect(sweep).toContainElement(note);
    expect(note.hidden).toBe(true);

    runNow.focus();
    fireEvent.click(runNow);
    expect(note.hidden).toBe(false);
    expect(document.activeElement).toBe(runNow);
    expect(state.gateway.request).not.toHaveBeenCalledWith("maintenance.tasks.runNow", expect.anything());
    // A Run now that is free has nothing to explain.
    expect(within(row("Media cleanup")).getByRole("button", { name: "Run now: Media cleanup" }).hasAttribute("aria-describedby")).toBe(
      false,
    );
  });

  it("says a queued Run now is queued, and drops the reason once the task is free again", async () => {
    serve({ ok: true, payload: list() }, { "maintenance.tasks.runNow": (current) => ({ ...current, runNowRequestedAt: NOW }) });
    renderPage();
    await waitFor(() => row("Media cleanup"));
    const runNow = within(row("Media cleanup")).getByRole("button", { name: "Run now: Media cleanup" });
    fireEvent.click(runNow);
    await waitFor(() =>
      expect(
        within(row("Media cleanup")).getByRole("button", {
          name: "Run now: Media cleanup",
          description: "It is already queued to run next.",
        }),
      ).toBe(runNow),
    );
    // The read the page makes after a control has landed too.
    await waitFor(() => expect(listReads()).toBe(2));
    fireEvent.click(runNow);
    expect(within(row("Media cleanup")).getByText("It is already queued to run next.").hidden).toBe(false);
    expect(state.gateway.request.mock.calls.filter(([method]) => method === "maintenance.tasks.runNow")).toHaveLength(1);

    // The run started and finished: the next read has the task free, and the reason goes.
    serve({ ok: true, payload: list() });
    await act(async () => lastPoll()[0]());
    await waitFor(() => expect(runNow.hasAttribute("aria-describedby")).toBe(false));
    expect(within(row("Media cleanup")).queryByText("It is already queued to run next.")).toBeNull();

    // Queued again later, the reason waits to be asked for rather than showing at once.
    const queued = TASKS().map((each) => (each.name === "media-cleanup" ? { ...each, runNowRequestedAt: NOW } : each));
    serve({ ok: true, payload: list(queued) });
    await act(async () => lastPoll()[0]());
    await waitFor(() => expect(runNow.hasAttribute("aria-describedby")).toBe(true));
    expect(within(row("Media cleanup")).getByText("It is already queued to run next.").hidden).toBe(true);
  });

  // The page is two sections, each with its own heading (the house's section
  // layout): the scheduler's counts and time, then the tasks on one surface,
  // the column headings first and a hairline between rows, never a box per row.
  it("puts the scheduler and the tasks under their own headings, the tasks on one surface", async () => {
    serve({ ok: true, payload: list() });
    const { container } = renderPage();
    await waitFor(() => row("Media cleanup"));
    const classes = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/);
    expect(screen.getByRole("heading", { level: 2, name: "Scheduler" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Tasks" })).toBeTruthy();
    const tasks = screen.getByRole("list", { name: "Background tasks" });
    const surface = tasks.parentElement!;
    expect(classes(surface)).toEqual(expect.arrayContaining(["bg-card", "shadow-surface", "divide-y"]));
    expect(classes(tasks)).toContain("divide-y");
    const heading = container.querySelector("[data-controls-heading]")!.parentElement!;
    expect(heading.parentElement).toBe(surface);
    expect(classes(heading)).toEqual(expect.arrayContaining(["hidden", "[@container_bg-tasks_(min-width:52rem)]:grid"]));
    // No row draws a box of its own.
    for (const each of within(tasks).getAllByRole("listitem")) {
      expect(classes(each).filter((name) => /^(border|shadow|rounded)/.test(name))).toEqual([]);
    }
  });

  it("shows a skeleton, not words, once the first read has taken 300 ms", async () => {
    state.gateway.request.mockImplementation(() => new Promise(() => {}));
    const { container } = renderPage();
    expect(container.querySelector("[data-bg-tasks-skeleton]")).toBeNull();
    expect(screen.queryByText(/Loading/)).toBeNull();
    await waitFor(() => expect(container.querySelector("[data-bg-tasks-skeleton]")).not.toBeNull());
  });

  it("offers Try again after a failed first read, and reads again", async () => {
    serve({ ok: false, error: { code: "INVALID_REQUEST", message: "missing scope: operator.read" } });
    renderPage();
    const again = await waitFor(() => within(screen.getByRole("alert")).getByRole("button", { name: "Try again" }));
    serve({ ok: true, payload: list() });
    fireEvent.click(again);
    await waitFor(() => row("Media cleanup"));
    expect(listReads()).toBe(2);
  });

  it("polls every five seconds while the runtime reports its tasks", async () => {
    serve({ ok: true, payload: list() });
    renderPage();
    await waitFor(() => row("Media cleanup"));
    const [poll, enabled, intervalMs] = lastPoll();
    expect(enabled).toBe(true);
    expect(intervalMs).toBe(BACKGROUND_TASKS_POLL_MS);
    expect(BACKGROUND_TASKS_POLL_MS).toBe(5_000);
    const reads = listReads();
    await act(async () => poll());
    expect(listReads()).toBe(reads + 1);
  });

  // "Not available" is the runtime's standing answer, so asking every five
  // seconds only repeats it. Coming back to the page asks again.
  it("stops polling while background tasks are not available, and asks again on a remount", async () => {
    serve(UNAVAILABLE);
    const first = renderPage();
    await waitFor(() => expect(screen.getByText("Background tasks aren't available on this runtime")).toBeTruthy());
    expect(vi.mocked(useVisiblePolling).mock.calls[0]?.[1]).toBe(true);
    expect(lastPoll().slice(1)).toEqual([false, BACKGROUND_TASKS_POLL_MS]);
    expect(listReads()).toBe(1);

    first.unmount();
    renderPage();
    await waitFor(() => expect(listReads()).toBe(2));
    await waitFor(() => expect(screen.getByText("Background tasks aren't available on this runtime")).toBeTruthy());
  });

  it("keeps the last rows while disconnected, says they are the last answer, and holds the controls", async () => {
    serve({ ok: true, payload: list() });
    const view = renderPage();
    await waitFor(() => row("Media cleanup"));

    state.status = "reconnecting";
    view.rerender(page());
    expect(screen.getByRole("status").textContent).toContain(
      "Not connected to the runtime. The rows below are from the last answer, and the controls wait until it is back.",
    );
    expect(lastPoll()[1]).toBe(false);
    const pause = within(row("Media cleanup")).getByRole("button", { name: "Pause Media cleanup" });
    expect(pause.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(pause);
    expect(state.gateway.request).not.toHaveBeenCalledWith("maintenance.tasks.pause", expect.anything());

    const reads = listReads();
    state.status = "connected";
    view.rerender(page());
    await waitFor(() => expect(listReads()).toBe(reads + 1));
    expect(screen.queryByText(/Not connected to the runtime/)).toBeNull();
    expect(lastPoll()[1]).toBe(true);
  });

  it("adds the scheduler up in its own section above the tasks", async () => {
    serve({ ok: true, payload: list() });
    renderPage();
    const scheduler = await waitFor(() => screen.getByRole("region", { name: "Scheduler" }));
    // The fixture's one task in flight is running long: one task, counted once.
    expect(within(scheduler).getByText("4 tasks: 1 running long, 1 paused")).toBeTruthy();
    expect(within(scheduler).getByText("This hour (the last 30m)")).toBeTruthy();
    expect(
      within(scheduler).getByText("16 runs, 0 failed, 1.9s of maintenance, 160ms on the event loop (under 0.1% of that time)"),
    ).toBeTruthy();
    expect(within(scheduler).getByText("Since start (2h ago)")).toBeTruthy();
  });

  // The page's assistant reads the summary, not the rows, so the summary must
  // say what the scheduler row says: the event loop's share is of the time the
  // window covers, which after a roll is minutes, not an hour.
  it("tells the page's assistant the event loop's share is of the time covered, never of an hour", async () => {
    serve({ ok: true, payload: list() });
    renderPage();
    await waitFor(() => screen.getByRole("region", { name: "Scheduler" }));
    const summary = vi.mocked(useAssistDefinition).mock.calls.at(-1)?.[0].summary ?? "";
    expect(summary).toContain("the part that held the runtime's event loop and its share of the time covered");
    expect(summary).toContain("the event loop's share is of that time");
    expect(summary).not.toMatch(/of (the|an) hour/);
  });

  it("pauses a task from its row and shows it paused, with Resume in place of Pause", async () => {
    serve(
      { ok: true, payload: list() },
      {
        "maintenance.tasks.pause": (current) => ({ ...current, status: "paused", pausedAt: NOW, nextDueAt: null }),
      },
    );
    renderPage();
    const media = await waitFor(() => row("Media cleanup"));
    fireEvent.click(within(media).getByRole("button", { name: "Pause Media cleanup" }));

    await waitFor(() => expect(within(row("Media cleanup")).getByText("Paused")).toBeTruthy());
    expect(state.gateway.request).toHaveBeenCalledWith("maintenance.tasks.pause", { name: "media-cleanup" });
    expect(within(row("Media cleanup")).getByRole("button", { name: "Resume Media cleanup" })).toBeTruthy();
    expect(state.toast.success).toHaveBeenCalledWith("Media cleanup paused");
  });

  it("queues a Run now and says so", async () => {
    serve(
      { ok: true, payload: list() },
      {
        "maintenance.tasks.runNow": (current) => ({ ...current, runNowRequestedAt: NOW }),
      },
    );
    renderPage();
    const media = await waitFor(() => row("Media cleanup"));
    fireEvent.click(within(media).getByRole("button", { name: "Run now: Media cleanup" }));
    await waitFor(() => expect(within(row("Media cleanup")).getByText("Queued to run next")).toBeTruthy());
    expect(state.toast.success).toHaveBeenCalledWith("Media cleanup queued to run next");
  });

  it("shows a refusal's sentence and the task as the runtime says it now stands", async () => {
    serve(
      { ok: true, payload: list() },
      {
        // Paused meanwhile from another browser: the refusal carries the task as it stands.
        "maintenance.tasks.pause": (current) => {
          const standing: MaintenanceTask = { ...current, status: "paused", pausedAt: NOW - 5_000, nextDueAt: null };
          return {
            standing,
            refuse: {
              code: "INVALID_REQUEST",
              message: '"Media cleanup" is already paused. Resume it to let it run on its schedule again.',
              details: { reason: "already_paused", name: current.name, nextAction: "maintenance.tasks.resume", task: standing },
            },
          };
        },
      },
    );
    renderPage();
    const media = await waitFor(() => row("Media cleanup"));
    fireEvent.click(within(media).getByRole("button", { name: "Pause Media cleanup" }));
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        '"Media cleanup" is already paused. Resume it to let it run on its schedule again.',
      ),
    );
    expect(within(row("Media cleanup")).getByRole("button", { name: "Resume Media cleanup" })).toBeTruthy();
  });

  it("says plainly when the runtime has no background tasks to report", async () => {
    serve(UNAVAILABLE);
    renderPage();
    await waitFor(() => expect(screen.getByText("Background tasks aren't available on this runtime")).toBeTruthy());
    expect(screen.queryByRole("list", { name: "Background tasks" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows any other failure to load as an error", async () => {
    serve({ ok: false, error: { code: "INVALID_REQUEST", message: "missing scope: operator.read" } });
    renderPage();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("missing scope: operator.read"));
  });

  it("holds every control while the scheduler has stopped", async () => {
    serve({ ok: true, payload: { ...list(), stopped: true } });
    renderPage();
    const media = await waitFor(() => row("Media cleanup"));
    expect(screen.getByText(/The scheduler has stopped/)).toBeTruthy();
    for (const button of within(media).getAllByRole("button")) {
      expect(button.getAttribute("aria-disabled")).toBe("true");
    }
    // Held, not disabled: a click does nothing.
    fireEvent.click(within(media).getByRole("button", { name: "Pause Media cleanup" }));
    expect(state.gateway.request).not.toHaveBeenCalledWith("maintenance.tasks.pause", expect.anything());
  });

  // A focused button that turns disabled drops focus to the page, so a keyboard
  // user who pressed Pause had to start again from the top. The row holds its
  // controls with aria-disabled while the answer is on its way, and focus stays
  // on the button as it turns into Resume.
  it("keeps focus on the control that was pressed while the runtime answers, and on Resume after", async () => {
    serve({ ok: true, payload: list() });
    let answer: () => void = () => {};
    const listOnly = state.gateway.request.getMockImplementation()!;
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method !== "maintenance.tasks.pause") return listOnly(method, params);
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      const current = TASKS().find((row) => row.name === params?.name)!;
      return { ok: true, payload: { task: { ...current, status: "paused", pausedAt: NOW, nextDueAt: null } } };
    });
    renderPage();
    const media = await waitFor(() => row("Media cleanup"));
    const pause = within(media).getByRole("button", { name: "Pause Media cleanup" });
    pause.focus();
    fireEvent.click(pause);

    await waitFor(() => expect(pause.getAttribute("aria-disabled")).toBe("true"));
    expect((pause as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(pause);
    // A second press while the first is on its way sends nothing.
    fireEvent.click(pause);
    expect(state.gateway.request.mock.calls.filter(([method]) => method === "maintenance.tasks.pause")).toHaveLength(1);

    answer();
    const resume = await waitFor(() => within(row("Media cleanup")).getByRole("button", { name: "Resume Media cleanup" }));
    expect(document.activeElement).toBe(resume);
    expect(resume.getAttribute("aria-disabled")).toBe("false");
  });

  // Beside a pinned sidebar the page is far narrower than the window, so the
  // rows take their columns from the room they have (ui-responsive), never from
  // a viewport breakpoint.
  it("lays the rows out by the width of their own room, not the window's", async () => {
    serve({ ok: true, payload: list() });
    const { container } = renderPage();
    const media = await waitFor(() => row("Media cleanup"));
    const room = container.querySelector("[data-background-tasks-room]");
    expect(room?.className).toContain("[container-type:inline-size]");
    expect(room?.className).toContain("[container-name:bg-tasks]");
    expect(room).toContainElement(media);
    expect(media.className).toContain(
      "[@container_bg-tasks_(min-width:52rem)]:grid-cols-[minmax(0,1fr)_8.5rem_8rem_8rem_12rem]",
    );
    // The page's own rows; the shared page header above them is not this page's to change.
    const classes = [...room!.querySelectorAll("[class]")].flatMap((el) => (el.getAttribute("class") ?? "").split(/\s+/));
    expect(classes.filter((name) => /^(sm|md|lg|xl):/.test(name))).toEqual([]);
  });

  // The heading row and each task row are separate grids, so they line up
  // only when no track sizes itself to its row's content: an `auto` controls
  // track was as wide as each row's buttons (and 0 under the heading), and
  // How often, Last run and Next run sat up to 190px left of their headings.
  it("gives the heading row and every task row the same fixed tracks, so each column sits under its heading", async () => {
    serve({ ok: true, payload: list() });
    const { container } = renderPage();
    await waitFor(() => row("Media cleanup"));
    const heading = container.querySelector("[data-controls-heading]")!.parentElement!;
    expect(heading.getAttribute("aria-hidden")).toBe("true");
    const template = (el: Element) =>
      (el.getAttribute("class") ?? "").split(/\s+/).find((name) => name.includes(":grid-cols-["));
    const tracks = template(heading)!.replace(/^.*grid-cols-\[(.*)\]$/, "$1").split("_");
    expect(tracks).toHaveLength(5);
    for (const track of tracks) expect(track).toMatch(/^(minmax\(0,1fr\)|\d+(\.\d+)?rem)$/);
    for (const label of ["Media cleanup", "Channel health check", "Chat index sweep", "Usage retention prune"]) {
      expect(template(row(label))).toBe(template(heading));
    }
    // The controls column's heading cell is in the grid, not lifted out of it by sr-only.
    expect(heading.children).toHaveLength(5);
    for (const cell of heading.children) expect(cell.className).not.toContain("sr-only");
  });

  // A long description in the name cell stretched the row and left the other
  // columns beside a column of text (operator, 2026-10-18): it is a row of its
  // own across every column, in italics, and still follows the name in source
  // order, so a phone shows it under the name.
  it("gives a task's description a row of its own across every column, in italics", async () => {
    serve({ ok: true, payload: list() });
    renderPage();
    const media = await waitFor(() => row("Media cleanup"));
    const description = within(media).getByText("Deletes media files past their keep time.");
    expect(description.parentElement).toBe(media);
    expect(description.className).toContain("italic");
    expect(description.className).toContain("[@container_bg-tasks_(min-width:52rem)]:col-span-5");
    expect(description.className).toContain("[@container_bg-tasks_(min-width:52rem)]:row-start-2");
    const cells = [...media.children];
    expect(cells.indexOf(description)).toBe(1);
    expect(within(cells[0] as HTMLElement).getByRole("heading", { name: "Media cleanup" })).toBeTruthy();
  });

  // Compact h-8 buttons, 8px apart: on a touch screen each takes a press to
  // 44px high (dev-skills/ui-responsive), and keeps its look. Measured in
  // Chromium with a coarse pointer: the layer is 44px over a 32px button.
  it("gives every row button a finger's reach on a touch screen and keeps it compact", async () => {
    serve({ ok: true, payload: list() });
    renderPage();
    await waitFor(() => row("Media cleanup"));
    const buttons = screen.getAllByRole("button", { name: /^(Pause|Resume|Run now)/ });
    expect(buttons.length).toBe(7);
    for (const button of buttons) {
      expect(button.className.split(/\s+/)).toEqual(expect.arrayContaining(["relative", "h-8"]));
      const reach = button.querySelector("[data-touch-reach]");
      expect(reach?.getAttribute("aria-hidden")).toBe("true");
      expect(reach?.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["absolute", "inset-x-0", "-inset-y-[7px]", "hidden", "[@media(pointer:coarse)]:block"]),
      );
    }
  });
});
