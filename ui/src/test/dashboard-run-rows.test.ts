import { describe, expect, it } from "vitest";

import {
  compareLiveRuns,
  finishedRunsFromCards,
  historySummary,
  isDashboardAgentSession,
  liveRunFromCard,
  liveRunFromConversation,
  queuedRunFromWaiter,
  viewFinishedRun,
  viewLiveRun,
  HISTORY_WINDOW_MS,
  type LiveRun,
} from "@/components/dashboard/run-rows";
import { dashboardHrefForAutomationsView, dashboardWorkHref } from "@/components/dashboard/dashboard-links";
import type { ActiveAgentConversation } from "@/hooks/useActiveAgentConversations";
import type { JobSummary } from "@/gateway/jobsApi";
import type { CronJob, CronRunLogEntry } from "@/components/cron/cron-utils";
import type { FlowRun } from "@flowdown/types.js";
import {
  fromCronRunLog,
  fromCronRunningJob,
  fromFlowRun,
  fromJob,
  type AutomationCard,
} from "@/lib/automations";
import { lastPlainLine, plainLine } from "@/lib/plain-line";

const NOW = Date.parse("2026-10-13T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

function card(overrides: Partial<AutomationCard>): AutomationCard {
  return {
    id: "job:j1",
    kind: "job",
    bucket: "active",
    stateKey: "working",
    title: "Lisbon trip",
    statusLabel: "Running",
    statusTone: "running",
    createdAtMs: NOW - 10 * MIN,
    startedAtMs: NOW - 10 * MIN,
    agentIds: ["wanda"],
    href: "/jobs/j1",
    sourceId: "j1",
    ...overrides,
  };
}

function job(overrides: Partial<JobSummary>): JobSummary {
  return {
    id: "j1",
    title: "Lisbon trip",
    status: "active",
    createdAt: new Date(NOW - 10 * MIN).toISOString(),
    updatedAt: new Date(NOW - MIN).toISOString(),
    workspaces: [],
    team: {
      coordinator: { agentId: "wanda", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    ...overrides,
  } as JobSummary;
}

describe("the automation normalisers carry progress facts", () => {
  it("a job reports its task counts and why it waits", () => {
    const result = fromJob(job({
      counts: { tasks: 9, tasksDone: 4, tasksFailed: 1, runs: 1, runsActive: 1, runsDone: 0, runsFailed: 0 },
      orchestrator: { pendingReview: { summary: "Approve the hotel" } },
    }));
    expect(result?.sourceId).toBe("j1");
    expect(result?.progress).toEqual({ done: 4, total: 9, failed: 1, unit: "tasks", current: "Approve the hotel" });
  });

  it("a job with no tasks yet reports no count rather than 0 of 0", () => {
    const result = fromJob(job({ counts: { tasks: 0, tasksDone: 0, tasksFailed: 0, runs: 0, runsActive: 0, runsDone: 0, runsFailed: 0 } }));
    expect(result?.progress?.total).toBeUndefined();
  });

  it("a cancelled job is marked cancelled, not just failed", () => {
    const result = fromJob(job({ status: "cancelled" }));
    expect(result?.bucket).toBe("failed");
    expect(result?.cancelled).toBe(true);
  });

  it("a flow reports completed steps and the step in hand, but no total", () => {
    const run = {
      id: "r1", flowName: "invoice-intake", flowPath: "flows/invoice-intake", status: "running",
      currentStep: "Extract totals", waitState: null, agentId: "mai", startedAt: new Date(NOW - MIN).toISOString(),
      completedAt: null, steps: {
        watch: { name: "watch", status: "completed", attempts: 1 },
        download: { name: "download", status: "completed", attempts: 1 },
        extract: { name: "extract", status: "running", attempts: 1 },
      },
    } as unknown as FlowRun;
    const result = fromFlowRun(run);
    expect(result.sourceId).toBe("invoice-intake");
    expect(result.progress).toEqual({ done: 2, unit: "steps", current: "Extract totals" });
  });

  it("a running scheduled task carries its previous run's duration", () => {
    const cron = {
      id: "triage", name: "Email triage", enabled: true, agentId: "mai", updatedAtMs: NOW,
      state: { runningAtMs: NOW - MIN, lastDurationMs: 140_000 },
    } as unknown as CronJob;
    expect(fromCronRunningJob(cron).progress).toEqual({ typicalMs: 140_000 });
  });
});

describe("which agent sessions the dashboard lists", () => {
  it.each([
    ["agent:mai:main", true],
    ["agent:mai:subagent:a2a-peer", true],
    ["agent:mai:subagent:helper-1", true],
    ["agent:passthrough:aa:chat-1", true],
    ["agent:mai:cron:triage:run:1", false],
    ["agent:mai:flowdown:run-1", false],
    ["agent:main:subagent:job-j1-run1", false],
    ["agent:passthrough:fold:summary", false],
  ])("%s -> %s", (sessionKey, expected) => {
    expect(isDashboardAgentSession(sessionKey)).toBe(expected);
  });
});

describe("the bar for running work", () => {
  it("counts a job's tasks", () => {
    const run = liveRunFromCard(card({ progress: { done: 4, total: 9, unit: "tasks", current: "Compare hotels" } }))!;
    expect(viewLiveRun(run, NOW)).toEqual({
      tone: "running",
      bar: { shape: "fill", fraction: 4 / 9 },
      detail: "Compare hotels",
      status: "4 / 9 tasks",
    });
    expect(run.stop).toEqual({ kind: "job", jobId: "j1" });
  });

  it("holds a job that needs the operator, amber, with its count", () => {
    const run = liveRunFromCard(card({ stateKey: "needs_input", progress: { done: 6, total: 10, unit: "tasks", current: "Approve 3 drafts" } }))!;
    const view = viewLiveRun(run, NOW);
    expect(view.tone).toBe("waiting");
    expect(view.bar).toEqual({ shape: "fill", fraction: 0.6 });
    expect(view.status).toBe("Needs you · 6 / 10");
  });

  it("holds a waiting flow with no count as a still hatch", () => {
    const run = liveRunFromCard(card({ kind: "flow", stateKey: "needs_input", progress: { done: 1, unit: "steps" } }))!;
    expect(viewLiveRun(run, NOW).bar).toEqual({ shape: "held" });
  });

  it("estimates a scheduled task from its previous run, then says when it overruns", () => {
    const run = liveRunFromCard(card({ kind: "cron", startedAtMs: NOW - 70_000, progress: { typicalMs: 140_000 } }))!;
    const early = viewLiveRun(run, NOW);
    expect(early.bar).toEqual({ shape: "fill", fraction: 0.5 });
    expect(early.status).toBe("About 1m 10s left");
    expect(early.detail).toBe("Last time 2m 20s");

    const late = viewLiveRun(run, NOW + 80_000);
    expect(late.bar).toEqual({ shape: "overrun" });
    expect(late.status).toBe("Longer than last time");
  });

  it("sweeps when there is no total, naming the steps done", () => {
    const run = liveRunFromCard(card({ kind: "flow", progress: { done: 2, unit: "steps", current: "Extract totals" } }))!;
    expect(viewLiveRun(run, NOW)).toEqual({ tone: "running", bar: { shape: "sweep" }, detail: "Extract totals", status: "2 steps done" });
    expect(run.stop).toBeUndefined();
  });

  it("an agent at work sweeps with the latest line it wrote", () => {
    const conversation = {
      sessionKey: "agent:mai:main", sessionId: "s1", agentId: "mai", projectId: "p1", startedAt: NOW - MIN,
      runs: [], session: { title: "Weekly meal plan" }, latestLine: { role: "user", text: "Plan my meals" },
      liveText: "Looking at recipes\nChecking the fridge list", liveUpdatedAt: NOW,
    } as unknown as ActiveAgentConversation;
    const run = liveRunFromConversation(conversation);
    expect(run.title).toBe("Weekly meal plan");
    expect(run.href).toBe("/chat/agent/mai/main");
    expect(viewLiveRun(run, NOW)).toEqual({ tone: "running", bar: { shape: "sweep" }, detail: "Checking the fridge list", status: "Working" });
  });

  it("cleans the streaming reply before it becomes a row's detail", () => {
    const base = {
      sessionKey: "agent:mai:main", sessionId: "s1", agentId: "mai", projectId: "p1", startedAt: NOW - MIN,
      runs: [], session: { title: "Weekly meal plan" }, latestLine: { role: "user", text: "Plan my meals" }, liveUpdatedAt: NOW,
    };
    const tagged = liveRunFromConversation({
      ...base,
      liveText: "<think>Which recipes first?</think>Checking the fridge list [[e:say]]",
    } as unknown as ActiveAgentConversation);
    const detail = viewLiveRun(tagged, NOW).detail ?? "";
    expect(detail).toContain("Checking the fridge list");
    expect(detail).not.toMatch(/<think>|\[\[e:|Which recipes first/);

    const silent = liveRunFromConversation({ ...base, liveText: "NO_REPLY" } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(silent, NOW).detail).toBe("Plan my meals");
  });

  it("turns formatting marks into plain words on both liveText and latestLine", () => {
    const base = {
      sessionKey: "agent:mai:main", sessionId: "s1", agentId: "mai", projectId: "p1", startedAt: NOW - MIN,
      runs: [], session: { title: "Weekly meal plan" }, latestLine: null, liveText: null, liveUpdatedAt: NOW,
      previewLoaded: true,
    };

    const fromLive = liveRunFromConversation({
      ...base,
      liveText: "- **Opening hours:** see [the plan](/chat/x) and `24 December`",
    } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(fromLive, NOW).detail).toBe("Opening hours: see the plan and 24 December");

    const fromLatest = liveRunFromConversation({
      ...base,
      latestLine: { role: "assistant", text: "**Checks before the tag.** If either fails" },
    } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(fromLatest, NOW).detail).toBe("Checks before the tag. If either fails");

    const unclosed = liveRunFromConversation({
      ...base,
      liveText: "**Goog",
    } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(unclosed, NOW).detail).toBe("Goog");

    const trailingMarks = liveRunFromConversation({
      ...base,
      liveText: "1. Checked the draft\n---",
    } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(trailingMarks, NOW).detail).toBe("Checked the draft");

    const liveOnlyMarks = liveRunFromConversation({
      ...base,
      liveText: "---\n```ts\n```",
      latestLine: { role: "assistant", text: "### Ready to ship" },
    } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(liveOnlyMarks, NOW).detail).toBe("Ready to ship");
  });

  it("shows No message to show for an agent only after its first read answers, and never for a job", () => {
    const base = {
      sessionKey: "agent:mai:main", sessionId: "s1", agentId: "mai", projectId: "p1", startedAt: NOW - MIN,
      runs: [], session: { title: "December invoices" }, latestLine: null, liveText: null, liveUpdatedAt: null,
    };

    const loading = liveRunFromConversation({ ...base, previewLoaded: false } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(loading, NOW).detail).toBeUndefined();

    const loadedEmpty = liveRunFromConversation({ ...base, previewLoaded: true } as unknown as ActiveAgentConversation);
    expect(viewLiveRun(loadedEmpty, NOW).detail).toBe("No message to show");

    const jobNoDetail = liveRunFromCard(card({ progress: undefined }))!;
    expect(viewLiveRun(jobNoDetail, NOW)).toEqual({
      tone: "running",
      bar: { shape: "sweep" },
      detail: undefined,
      status: "Working",
    });

    const jobZeroTotal = liveRunFromCard(card({ progress: { done: 0, total: 0, unit: "tasks" } }))!;
    expect(viewLiveRun(jobZeroTotal, NOW)).toEqual({
      tone: "running",
      bar: { shape: "sweep" },
      detail: undefined,
      status: "Working",
    });
  });

  it("queues an agent turn with its place, and skips a job worker's turn", () => {
    const run = queuedRunFromWaiter({ class: "interactive", sessionKey: "agent:general:main", enqueuedAtMs: NOW, position: 1 })!;
    expect(viewLiveRun(run, NOW)).toEqual({ tone: "queued", bar: { shape: "queued" }, detail: "Next in line", status: "Queued" });
    expect(queuedRunFromWaiter({ class: "background", sessionKey: "agent:main:subagent:job-j1-r1", enqueuedAtMs: NOW, position: 2 })).toBeNull();
    expect(queuedRunFromWaiter({ class: "background", enqueuedAtMs: NOW, position: 3 })).toBeNull();
  });

  it("shows Paused: disk on a background waiter held by disk-critical (T-1202)", () => {
    const holds = [{ key: "disk-critical", reason: "disk critical: free space is nearly exhausted", sinceMs: NOW - 5_000 }];
    const held = queuedRunFromWaiter(
      { class: "background", sessionKey: "agent:daedalus:subagent:a2a-roller", enqueuedAtMs: NOW, position: 1 },
      holds,
    )!;
    expect(held.phase).toBe("paused");
    expect(held.phaseLabel).toBe("Paused: disk");
    expect(viewLiveRun(held, NOW)).toMatchObject({
      tone: "paused",
      bar: { shape: "held" },
      status: "Paused: disk",
    });

    const operatorWaiter = queuedRunFromWaiter(
      { class: "background", sessionKey: "agent:daedalus:subagent:a2a-roller", enqueuedAtMs: NOW, position: 2, operator: true },
      holds,
    )!;
    expect(operatorWaiter.phase).toBe("queued");
  });

  it("orders work waiting on the operator first, then newest, then the queue", () => {
    const at = (id: string, phase: LiveRun["phase"], startedAtMs: number, queuePosition?: number): LiveRun =>
      ({ id, kind: "job", title: id, href: "/", phase, startedAtMs, queuePosition });
    const ordered = [
      at("old", "running", NOW - HOUR),
      at("queued-2", "queued", NOW, 2),
      at("new", "running", NOW - MIN),
      at("waiting", "waiting", NOW - 2 * HOUR),
      at("queued-1", "queued", NOW, 1),
    ].sort(compareLiveRuns).map((run) => run.id);
    expect(ordered).toEqual(["waiting", "new", "old", "queued-1", "queued-2"]);
  });

  it("does not list finished cards as running", () => {
    expect(liveRunFromCard(card({ bucket: "completed", stateKey: "completed" }))).toBeNull();
  });
});

describe("the last 24 hours", () => {
  const cronRun = (jobId: string, ts: number, status: CronRunLogEntry["status"], durationMs: number, summary?: string) =>
    fromCronRunLog({ ts, jobId, jobName: "Flight price watch", action: "finished", status, durationMs, summary } as CronRunLogEntry);

  it("keeps finished work inside the window, newest first", () => {
    const runs = finishedRunsFromCards([
      card({ id: "job:a", bucket: "completed", stateKey: "completed", endedAtMs: NOW - 2 * HOUR }),
      card({ id: "job:b", bucket: "completed", stateKey: "completed", endedAtMs: NOW - HISTORY_WINDOW_MS - MIN }),
      card({ id: "job:c", bucket: "completed", stateKey: "completed", endedAtMs: NOW - HOUR }),
      card({ id: "job:live" }),
    ], NOW);
    expect(runs.map((run) => run.id)).toEqual(["job:c", "job:a"]);
  });

  it("folds a repeating schedule into one row with a segment per run", () => {
    const runs = finishedRunsFromCards([
      cronRun("watch", NOW - 3 * HOUR, "ok", 30_000),
      cronRun("watch", NOW - HOUR, "ok", 40_000, "Fares unchanged"),
      cronRun("watch", NOW - 2 * HOUR, "error", 20_000),
      cronRun("backup", NOW - 5 * HOUR, "ok", 60_000),
    ], NOW, { cronHref: (id) => `/cron/${id}?scope=all` });
    expect(runs).toHaveLength(2);
    const group = runs[0];
    expect(group).toMatchObject({
      id: "cron-group:watch",
      href: "/cron/watch?scope=all",
      outcome: "failed",
      durationMs: 30_000,
      endedAtMs: NOW - HOUR,
      result: "Fares unchanged",
      repeats: ["done", "failed", "done"],
    });
    expect(viewFinishedRun(group)).toEqual({
      tone: "failed",
      bar: { shape: "segments", outcomes: ["done", "failed", "done"] },
      detail: "Fares unchanged",
      status: "1 of 3 failed",
    });
    expect(runs[1].repeats).toBeUndefined();
    expect(historySummary(runs)).toEqual({ total: 4, done: 3, failed: 1, stopped: 0 });
  });

  it("ends a failed or stopped bar where the work stopped", () => {
    const [failed] = finishedRunsFromCards([
      card({ bucket: "failed", stateKey: "failed", endedAtMs: NOW - HOUR, progress: { done: 5, total: 8, unit: "tasks" } }),
    ], NOW);
    expect(viewFinishedRun(failed)).toMatchObject({ tone: "failed", bar: { shape: "fill", fraction: 5 / 8 }, status: "Failed · 5 / 8" });

    const [stopped] = finishedRunsFromCards([
      card({ bucket: "failed", stateKey: "failed", cancelled: true, endedAtMs: NOW - HOUR, progress: { done: 2, total: 5, unit: "tasks" } }),
    ], NOW);
    expect(stopped.outcome).toBe("stopped");
    expect(viewFinishedRun(stopped)).toMatchObject({ tone: "stopped", bar: { shape: "fill", fraction: 0.4 }, status: "Stopped · 2 / 5" });
  });

  it("draws a finished run with no count as a full bar in its outcome's colour", () => {
    const [done] = finishedRunsFromCards([cronRun("backup", NOW - HOUR, "ok", 60_000, "Snapshot saved")], NOW);
    expect(viewFinishedRun(done)).toEqual({ tone: "done", bar: { shape: "fill", fraction: 1 }, detail: "Snapshot saved", status: "Done" });
    const [skipped] = finishedRunsFromCards([cronRun("backup", NOW - HOUR, "skipped", 0)], NOW);
    expect(viewFinishedRun(skipped).status).toBe("Skipped");
  });

  it("names a deleted one-off timer by its message or Timer, never by raw UUID", () => {
    const withMessage = fromCronRunLog({
      ts: NOW - MIN,
      jobId: "8ea58cd1-c061-489f-84ab-a4d92dd6f0f9",
      action: "finished",
      status: "ok",
      durationMs: 13,
      summary: "Check the gateway after the restart",
    } as CronRunLogEntry);
    expect(withMessage.title).toBe("Check the gateway after the restart");
    expect(withMessage.description).toBeUndefined();

    const multiLine = fromCronRunLog({
      ts: NOW - MIN,
      jobId: "698b76dc-d467-41cd-88fc-c0ddcc4454bf",
      action: "finished",
      status: "ok",
      durationMs: 22,
      summary: "Checkpoint check\nAll queues drained cleanly",
    } as CronRunLogEntry);
    expect(multiLine.title).toBe("Checkpoint check");
    expect(multiLine.description).toBe("All queues drained cleanly");

    const withoutMessage = fromCronRunLog({
      ts: NOW - MIN,
      jobId: "9a1c3f11-84c2-42d0-b110-4b887a123401",
      action: "finished",
      status: "ok",
      durationMs: 4,
    } as CronRunLogEntry);
    expect(withoutMessage.title).toBe("Timer");
    expect(withoutMessage.description).toBeUndefined();

    const failedWithoutMessage = fromCronRunLog({
      ts: NOW - MIN,
      jobId: "60d14bde-c744-43a8-87b1-1de428902d95",
      action: "finished",
      status: "error",
      durationMs: 8,
      error: "Connection refused",
    } as CronRunLogEntry);
    expect(failedWithoutMessage.title).toBe("Timer");
    expect(failedWithoutMessage.description).toBe("Connection refused");
  });

  it("falls back to the agent display name when session metadata has not arrived yet", () => {
    const conversation = {
      sessionKey: "agent:agy-pc-d2:acp:2a78e1fb-ae6d-4090-a3e3-ed91e40ab84",
      sessionId: "s1",
      agentId: "agy-pc-d2",
      projectId: "p1",
      startedAt: NOW - MIN,
      runs: [],
      session: null,
      latestLine: null,
      liveText: null,
      liveUpdatedAt: null,
    } as unknown as ActiveAgentConversation;
    const run = liveRunFromConversation(conversation, { id: "agy-pc-d2", name: "Antigravity d2" } as never);
    expect(run.title).toBe("Antigravity d2");
  });
});

describe("plainLine helper", () => {
  it("strips markdown formatting while keeping literal tokens as written", () => {
    expect(plainLine("**Checks before the tag.**")).toBe("Checks before the tag.");
    expect(plainLine("Run `vitest` now")).toBe("Run vitest now");
    expect(plainLine("- **`account_use` and `agent_use`")).toBe("account_use and agent_use");
    expect(plainLine("1. First step")).toBe("First step");
    expect(plainLine("## Heading title")).toBe("Heading title");
    expect(plainLine("See [the plan](/chat/x) now")).toBe("See the plan now");
    expect(plainLine("**Goog")).toBe("Goog");
    expect(plainLine("*Goog")).toBe("Goog");
    expect(plainLine("---")).toBe("");
    expect(plainLine("```ts")).toBe("");
    expect(lastPlainLine("Real words\n---\n```")).toBe("Real words");

    expect(plainLine("[*]")).toBe("[*]");
    expect(plainLine("2 * 3")).toBe("2 * 3");
    expect(plainLine("snake_case")).toBe("snake_case");
    expect(plainLine("C#")).toBe("C#");
    expect(plainLine("~/projects/demo")).toBe("~/projects/demo");
    expect(plainLine("#1878")).toBe("#1878");
    expect(plainLine("Check [*] and 2 * 3 in snake_case for C# at ~/projects/demo #1878"))
      .toBe("Check [*] and 2 * 3 in snake_case for C# at ~/projects/demo #1878");
  });

  it("handles 200,000 characters of [ and * quickly", () => {
    const startBracket = performance.now();
    expect(plainLine("[".repeat(200_000)).length).toBe(200_000);
    expect(performance.now() - startBracket).toBeLessThan(500);

    const startStar = performance.now();
    expect(plainLine("*".repeat(200_000))).toBe("");
    expect(performance.now() - startStar).toBeLessThan(500);
  });
});

describe("links into the dashboard's list (B70)", () => {
  it("filters by status in the URL", () => {
    expect(dashboardWorkHref()).toBe("/dashboard");
    expect(dashboardWorkHref("failed")).toBe("/dashboard?status=failed");
  });

  it("lands the retired Active page's views on the matching filter", () => {
    expect(dashboardHrefForAutomationsView(undefined)).toBe("/dashboard");
    expect(dashboardHrefForAutomationsView("overview")).toBe("/dashboard");
    expect(dashboardHrefForAutomationsView("active")).toBe("/dashboard?status=active");
    expect(dashboardHrefForAutomationsView("completed")).toBe("/dashboard?status=completed");
    expect(dashboardHrefForAutomationsView("failed")).toBe("/dashboard?status=failed");
    expect(dashboardHrefForAutomationsView("../admin")).toBe("/dashboard");
  });
});
