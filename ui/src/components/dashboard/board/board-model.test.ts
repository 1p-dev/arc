import { describe, expect, it } from "vitest";
import type { FinishedRun } from "@/components/dashboard/run-rows";
import type { ActiveAgentConversation } from "@/hooks/useActiveAgentConversations";
import type { AutomationCard } from "@/lib/automations";
import type { WaitingRow } from "@/lib/inbox/inbox-model";
import type { AgentEntry } from "@/monitors/agents";
import {
  DEFAULT_BOARD_OPEN_LIMIT,
  type JournalBoardCard,
  type JournalBoardResponse,
  type SessionTodoSummary,
} from "./board-api";
import { buildBoardViewModel } from "./board-model";

const NOW = Date.UTC(2026, 11, 28, 14, 0, 0);
const MIN = 60_000;

function makeJournalCard(overrides: Partial<JournalBoardCard> & { id: number; taskId: string }): JournalBoardCard {
  return {
    at: NOW - 10 * MIN,
    project: "proj-1p",
    sessionKey: `agent:dev-${overrides.id}:web:c1`,
    who: `Dev ${overrides.id}`,
    status: "active",
    headline: `Task ${overrides.taskId}`,
    note: `Working on ${overrides.taskId}`,
    urgency: "routine",
    ...overrides,
  };
}

function makeLiveConv(agentId: string, sessionKey: string, overrides: Partial<ActiveAgentConversation> = {}): ActiveAgentConversation {
  return {
    sessionKey,
    sessionId: `sid-${sessionKey}`,
    agentId,
    projectId: "proj-1p",
    startedAt: NOW - 12 * MIN,
    runs: [{ sessionKey, sessionId: `sid-${sessionKey}`, runId: `run-${sessionKey}`, agentId, projectId: "proj-1p", startedAt: NOW - 12 * MIN, origin: "chat" }],
    session: null,
    latestLine: null,
    liveText: null,
    liveUpdatedAt: NOW - MIN,
    ...overrides,
  };
}

function makeSevenDays(todayDone: number) {
  return [
    { key: "2026-12-22", moves: 12, completed: 8, partial: false },
    { key: "2026-12-23", moves: 18, completed: 11, partial: false },
    { key: "2026-12-24", moves: 9, completed: 6, partial: false },
    { key: "2026-12-25", moves: 4, completed: 3, partial: false },
    { key: "2026-12-26", moves: 21, completed: 14, partial: false },
    { key: "2026-12-27", moves: 30, completed: 25, partial: false },
    { key: "2026-12-28", moves: 44, completed: todayDone, partial: false },
  ];
}

describe("buildBoardViewModel", () => {
  it("attaches steps and live-running state ONLY to a chat's single primary card (newest active, else newest open)", () => {
    const busyChat = "agent:ada:web:c1";
    const waitingChat = "agent:marlow:web:c2";
    const open: JournalBoardCard[] = [
      makeJournalCard({ id: 1, taskId: "older-active", sessionKey: busyChat, status: "active", at: NOW - 20 * MIN, headline: "Older active" }),
      makeJournalCard({ id: 2, taskId: "newest-active", sessionKey: busyChat, status: "active", at: NOW - 3 * MIN, headline: "Newest active" }),
    ];
    for (let i = 0; i < 18; i += 1) {
      open.push(
        makeJournalCard({
          id: 10 + i,
          taskId: `busy-wait-${i}`,
          sessionKey: busyChat,
          status: "waiting",
          at: NOW - (1 + i) * MIN,
          waitsOn: { kind: "time", ref: new Date(NOW + 60 * MIN).toISOString() },
          headline: `Busy wait ${i}`,
        }),
      );
    }
    // Waiting-only chat (no active card): newest open waiting card gets steps, older does not.
    open.push(
      makeJournalCard({ id: 50, taskId: "w-old", sessionKey: waitingChat, status: "waiting", at: NOW - 30 * MIN, waitsOn: { kind: "time", ref: new Date(NOW + 60 * MIN).toISOString() }, headline: "Wait old" }),
      makeJournalCard({ id: 51, taskId: "w-new", sessionKey: waitingChat, status: "waiting", at: NOW - 5 * MIN, waitsOn: { kind: "time", ref: new Date(NOW + 60 * MIN).toISOString() }, headline: "Wait new" }),
    );

    const todoSummaries: Record<string, SessionTodoSummary> = {
      [busyChat]: { done: 2, total: 4, failed: 0, currentText: "Finish board", currentStatus: "in_progress", hidden: false, updatedAt: NOW - MIN },
      [waitingChat]: { done: 1, total: 3, failed: 0, hidden: true, updatedAt: NOW - MIN },
    };

    const vm = buildBoardViewModel({
      board: { ok: true, open, openTotal: open.length, openTruncated: false, doneTodayTotal: 0, doneToday: [], sevenDays: makeSevenDays(0), journalOldestAtMs: NOW - 10 * 86_400_000, cacheHit: true },
      todoSummaries,
      conversations: [makeLiveConv("ada", busyChat)],
      queue: null,
      automations: [],
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    const workingByTitle = new Map(vm.columns.working.map((c) => [c.title, c]));
    const nextByTitle = new Map(vm.columns.next.map((c) => [c.title, c]));
    // Only Newest active (on the running chat) stands in Working and gets steps + live running!
    expect(vm.columns.working.map((c) => c.title)).toEqual(["Newest active"]);
    expect(workingByTitle.get("Newest active")?.steps).toEqual({ done: 2, total: 4, failed: 0, currentText: "Finish board" });
    expect(workingByTitle.get("Newest active")?.isLiveRunning).toBe(true);
    expect(workingByTitle.get("Newest active")?.footLabel).toBe("2 of 4 steps");

    // Older active on the SAME chat moves to Next with "Not running right now" and NO steps.
    expect(nextByTitle.get("Older active")?.steps).toBeUndefined();
    expect(nextByTitle.get("Older active")?.isLiveRunning).toBe(false);
    expect(nextByTitle.get("Older active")?.summary).toBe("Not running right now");
    expect(nextByTitle.get("Older active")?.footLabel).toBe("Updated 20 min ago");

    // All 18 waiting cards on that SAME chat go to Next with "Waiting until ..." and NO steps.
    expect(nextByTitle.get("Busy wait 0")?.steps).toBeUndefined();
    expect(nextByTitle.get("Busy wait 0")?.isLiveRunning).toBe(false);
    expect(nextByTitle.get("Busy wait 0")?.summary).toMatch(/^Waiting until /);

    // Waiting-only non-running chat: newest open in Next gets hidden steps count only; older gets none.
    expect(nextByTitle.get("Wait new")?.steps).toEqual({ done: 1, total: 3, failed: 0 });
    expect(nextByTitle.get("Wait new")?.footLabel).toBe("1 of 3 steps");
    expect(nextByTitle.get("Wait old")?.steps).toBeUndefined();
  });

  it("joins jobs by taskId or :subagent:job-<id>, checks pendingReview field strictly, and includes today's finished jobs/flows in Done today", () => {
    const jobSession = "agent:ops:subagent:job-j-42:worker";
    const board: JournalBoardResponse = {
      ok: true,
      open: [
        makeJournalCard({ id: 1, taskId: "subtask-a", sessionKey: jobSession, status: "active", headline: "Deploy job work" }),
      ],
      openTotal: 1,
      openTruncated: false,
      doneTodayTotal: 2,
      doneToday: [
        makeJournalCard({ id: 2, taskId: "j-done-already", sessionKey: "agent:ops:subagent:job-j-done-already", status: "completed", headline: "Already in journal" }),
      ],
      sevenDays: makeSevenDays(2),
      journalOldestAtMs: NOW - 10 * 86_400_000,
      cacheHit: true,
    };

    const automations: AutomationCard[] = [
      // Joined via :subagent:job-j-42 -> must NOT appear as a second card, and its progress joins onto the journal card!
      { id: "job:j-42", kind: "job", bucket: "active", stateKey: "working", title: "Deploy job", statusLabel: "Running", statusTone: "running", createdAtMs: NOW - 15 * MIN, startedAtMs: NOW - 15 * MIN, agentIds: ["ops"], href: "/jobs/j-42", sourceId: "j-42", progress: { done: 2, total: 5 } },
      // Label contains the word "review" WITHOUT pendingReview=true -> must stay in Working, NOT Checking!
      { id: "job:j-label-only", kind: "job", bucket: "active", stateKey: "working", title: "Code review helper", statusLabel: "Running review", statusTone: "running", createdAtMs: NOW - 10 * MIN, startedAtMs: NOW - 10 * MIN, agentIds: ["dev"], href: "/jobs/j-label-only", sourceId: "j-label-only" },
      // pendingReview=true -> lands in Checking with "3 of 3 · Review"!
      { id: "job:j-real-review", kind: "job", bucket: "active", stateKey: "needs_input", title: "Release sign-off", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 8 * MIN, startedAtMs: NOW - 8 * MIN, agentIds: ["lead"], href: "/jobs/j-real-review", sourceId: "j-real-review", pendingReview: true, progress: { done: 3, total: 3 } },
    ];

    const recentRuns: FinishedRun[] = [
      // Duplicate of journal doneToday -> must NOT be counted twice.
      { id: "job:j-done-already", kind: "job", title: "Already in journal", href: "/jobs/j-done-already", outcome: "done", endedAtMs: NOW - 30 * MIN },
      // Completed today without journal entry -> adds +1 to Done today everywhere!
      { id: "flow:f-today", kind: "flow", title: "Morning digest flow", href: "/manage/flows/f-today", outcome: "done", endedAtMs: NOW - 20 * MIN },
      // Completed yesterday -> must NOT count in Done today.
      { id: "job:j-yesterday", kind: "job", title: "Yesterday job", href: "/jobs/j-yesterday", outcome: "done", endedAtMs: NOW - 20 * 60 * MIN },
      // Cron completed today -> stays on Running tab, NOT Done today.
      { id: "cron:c-today", kind: "cron", title: "Hourly sync", href: "/cron/c-today", outcome: "done", endedAtMs: NOW - 5 * MIN },
    ];

    const vm = buildBoardViewModel({
      board,
      todoSummaries: {},
      conversations: [],
      queue: null,
      automations,
      recentRuns,
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    // Job j-42 joined into the one journal card (inherited 2 of 5 steps), NOT duplicated.
    const liveHelper = vm.columns.working.find((c) => c.title === "Code review helper")!;
    const joinedDeploy = vm.columns.working.find((c) => c.title === "Deploy job work")!;
    expect(vm.columns.working).toHaveLength(2);
    expect(joinedDeploy.steps).toEqual({ done: 2, total: 5, failed: 0 });
    expect(liveHelper.footLabel).toBe("Working for 10 min");

    // Only pendingReview=true job landed in Checking.
    expect(vm.columns.checking.map((c) => [c.title, c.footLabel])).toEqual([["Release sign-off", "3 of 3 · Review"]]);

    // Done today = 2 (journal) + 1 (Morning digest flow) = 3 across subtitle, badge, and today's bar!
    expect(vm.hero.doneToday).toBe(3);
    expect(vm.counts.done).toBe(3);
    expect(vm.sevenDays[vm.sevenDays.length - 1]?.completed).toBe(3);
    expect(vm.columns.done.map((c) => c.title)).toContain("Morning digest flow");
    expect(vm.columns.done.map((c) => c.title)).not.toContain("Hourly sync");
  });

  it("truncation flag, Inbox + failed runs in Needs attention, honest time labels, lock wording, and real chat titles", () => {
    expect(DEFAULT_BOARD_OPEN_LIMIT).toBe(200);

    const board: JournalBoardResponse = {
      ok: true,
      open: [
        makeJournalCard({ id: 1, taskId: "lock-task", sessionKey: "agent:a1:web:1", status: "waiting", waitsOn: { kind: "lock", ref: "heavy-workstation" }, at: NOW - 15 * MIN }),
        makeJournalCard({ id: 2, taskId: "check-task", sessionKey: "agent:a2:web:2", status: "waiting", waitsOn: { kind: "run", ref: "whk_12345678" }, at: NOW - 5 * MIN }),
        makeJournalCard({ id: 3, taskId: "q-task", sessionKey: "agent:a3:web:3", status: "waiting", waitsOn: { kind: "question", ref: "op_99" }, at: NOW - 7 * MIN, headline: "Approve deploy" }),
      ],
      openTotal: 245,
      openTruncated: true,
      doneTodayTotal: 0,
      doneToday: [],
      sevenDays: makeSevenDays(0),
      journalOldestAtMs: NOW - 10 * 86_400_000,
      cacheHit: true,
    };

    const inboxWaiting: WaitingRow[] = [
      {
        id: "op_99",
        raw: null,
        agent: { agentId: "a3", name: "Theo", sessionKey: "agent:a3:web:3", hasChat: true },
        projectId: "proj-1p",
        project: "Player One",
        tag: "",
        freeTags: [],
        subject: "Approve deploy to production?",
        tagline: "",
        recipientName: "",
        channels: [],
        forOthers: false,
        state: "waiting",
        stateLabel: "",
        priority: "high",
        priorityRank: 2,
        urgency: "urgent",
        urgentReason: "",
        unread: true,
        isInfo: false,
        updatedMark: false,
        dueSoon: false,
        deadlineMs: null,
        createdMs: NOW - 7 * MIN,
        updatedMs: NOW - 7 * MIN,
        timeLabel: "7m",
        timeMs: NOW - 7 * MIN,
        askSig: { question: "", optionsKey: "", recommendation: "", priorityRank: 2, deadlineMs: null },
      },
    ];

    const recentRuns: FinishedRun[] = [
      { id: "job:j-fail", kind: "job", title: "Nightly index rebuild", href: "/jobs/j-fail", outcome: "failed", endedAtMs: NOW - 10 * MIN },
    ];

    const vm = buildBoardViewModel({
      board,
      todoSummaries: {},
      conversations: [
        makeLiveConv("cora", "agent:cora:web:live", {
          startedAt: NOW - 12 * MIN,
          session: { sessionKey: "agent:cora:web:live", title: "Investigate cache spike" } as never,
        }),
      ],
      queue: {
        budget: 4,
        reservedInteractive: 1,
        executing: { total: 1, interactive: 1, background: 0 },
        backgroundHeld: false,
        holds: [],
        waiting: [{ class: "interactive", sessionKey: "agent:nora:web:q1", runId: "rq-1", enqueuedAtMs: NOW - 14 * MIN, position: 1 }],
      },
      queuedTitles: { "agent:nora:web:q1": "Prepare Q4 board deck" },
      automations: [],
      recentRuns,
      inboxWaiting,
      agentsById: new Map([["cora", { id: "cora", name: "Cora" } as AgentEntry], ["nora", { id: "nora", name: "Nora" } as AgentEntry]]),
      systemAlerts: [],
      nowMs: NOW,
    });

    // Truncation metadata carried.
    expect(vm.openTruncated).toBe(true);
    expect(vm.openTotal).toBe(245);

    // Inbox waiting question (deduped against journal question ref op_99) + failed job in Needs attention.
    expect(vm.attention).toHaveLength(2);
    expect(vm.attention.map((a) => [a.what, a.href, a.tone])).toEqual([
      ["Approve deploy to production?", "/inbox/op_99", "danger"],
      ["Nightly index rebuild", "/jobs/j-fail", "danger"],
    ]);

    // Lock wait stands in Next and says "Waiting for its turn" — never exposes raw lock name.
    const lockCard = vm.columns.next.find((c) => c.id.endsWith(":lock-task"))!;
    expect(lockCard.waitLabel).toBe("Waiting for its turn");
    expect(lockCard.summary).toBe("Waiting for its turn");
    expect(lockCard.summary).not.toContain("pc-heavy");
    expect(lockCard.footLabel).toBe("Updated 15 min ago");

    // Honest time labels & real chat titles.
    const liveCard = vm.columns.working.find((c) => c.sessionKey === "agent:cora:web:live")!;
    expect(liveCard.title).toBe("Investigate cache spike");
    expect(liveCard.footLabel).toBe("Working for 12 min");

    // Next order: operator question first, queued second, waiting lock third.
    expect(vm.columns.next.map((c) => c.title)).toEqual(["Approve deploy", "Prepare Q4 board deck", "Task lock-task"]);
    expect(vm.columns.next[1]?.footLabel).toBe("Queued 14 min");
    // Next total: openTotal (245) - working open tasks (0) - checking open tasks (1) + queued (1) = 245.
    expect(vm.counts.next).toBe(245);
    expect(vm.counts.working).toBe(1);
    expect(vm.counts.checking).toBe(1);

    const checkCard = vm.columns.checking[0]!;
    expect(checkCard.footLabel).toBe("Checking for 5 min");
  });

  it("renders scrubbed/empty sessionKey cards without link or key-derived avatar", () => {
    const vm = buildBoardViewModel({
      board: {
        ok: true,
        open: [makeJournalCard({ id: 10, taskId: "moved-open", sessionKey: null, who: "Reviewer", headline: "Cross-project task", status: "waiting", waitsOn: { kind: "question", ref: "op_9" } })],
        openTotal: 1,
        openTruncated: false,
        doneTodayTotal: 1,
        doneToday: [makeJournalCard({ id: 11, taskId: "moved-done", sessionKey: "", who: "Builder", headline: "Completed moved task", status: "completed" })],
        sevenDays: makeSevenDays(1),
        journalOldestAtMs: NOW - 10 * 86_400_000,
        cacheHit: true,
      },
      todoSummaries: {},
      conversations: [],
      queue: null,
      automations: [],
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    expect(vm.columns.next[0]?.href).toBeUndefined();
    expect(vm.columns.next[0]?.agentId).toBeUndefined();
    expect(vm.columns.next[0]?.avatarUrl).toBeUndefined();
    expect(vm.columns.next[0]?.agentName).toBe("Reviewer");
    expect(vm.columns.working).toHaveLength(0);
    expect(vm.columns.done[0]?.href).toBeUndefined();
    expect(vm.columns.done[0]?.agentId).toBeUndefined();
    expect(vm.columns.done[0]?.avatarUrl).toBeUndefined();
    expect(vm.columns.done[0]?.agentName).toBe("Builder");
  });

  it("carries joined job paused/needs_input/attention states onto the joined card in Next, counts Checking time from journal entry, and gives a running chat with only a Checking task its own Working card", () => {
    const checkSession = "agent:felix:web:r1";
    const pausedJobSession = "agent:ops:subagent:job-j-paused:worker";
    const needsInputJobSession = "agent:ops:subagent:job-j-input:worker";
    const board: JournalBoardResponse = {
      ok: true,
      open: [
        makeJournalCard({ id: 1, taskId: "check-live", sessionKey: checkSession, status: "waiting", waitsOn: { kind: "review", ref: "agent:robin:acp:1" }, at: NOW - 5 * MIN, headline: "Reviewing checkout" }),
        makeJournalCard({ id: 2, taskId: "sub-1", sessionKey: pausedJobSession, status: "active", at: NOW - 8 * MIN, headline: "Paused job task" }),
        makeJournalCard({ id: 3, taskId: "sub-2", sessionKey: needsInputJobSession, status: "active", at: NOW - 6 * MIN, headline: "Needs input job task" }),
      ],
      openTotal: 3,
      openTruncated: false,
      doneTodayTotal: 0,
      doneToday: [],
      sevenDays: makeSevenDays(0),
      journalOldestAtMs: NOW - 10 * 86_400_000,
      cacheHit: true,
    };

    const automations: AutomationCard[] = [
      { id: "job:j-paused", kind: "job", bucket: "active", stateKey: "paused", title: "Paused job", statusLabel: "Paused", statusTone: "idle", createdAtMs: NOW - 20 * MIN, agentIds: ["ops"], href: "/jobs/j-paused", sourceId: "j-paused", progress: { done: 0, total: 3, current: "Paused by operator" } },
      { id: "job:j-input", kind: "job", bucket: "active", stateKey: "needs_input", title: "Needs input job", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 15 * MIN, agentIds: ["ops"], href: "/jobs/j-input", sourceId: "j-input" },
    ];

    const vm = buildBoardViewModel({
      board,
      todoSummaries: {},
      // Live chat started 30 min ago, while its Checking journal entry is 5 min ago.
      conversations: [makeLiveConv("felix", checkSession, { startedAt: NOW - 30 * MIN })],
      queue: null,
      automations,
      agentsById: new Map([["felix", { id: "felix", name: "Felix" } as AgentEntry]]),
      systemAlerts: [],
      nowMs: NOW,
    });

    // Checking card counts from row.at (5 min, not 30 min); running chat with only waiting tasks gets its own card in Working.
    expect(vm.columns.checking.map((c) => [c.title, c.footLabel])).toEqual([["Reviewing checkout", "Checking for 5 min"]]);
    expect(vm.columns.working.map((c) => [c.sessionKey, c.footLabel])).toEqual([[checkSession, "Working for 30 min"]]);

    // Joined needs_input job goes to Next (top band) with "Waiting for you" AND surfaces in Needs attention; paused job follows.
    expect(vm.columns.next.map((c) => [c.title, c.summary, c.footLabel])).toEqual([
      ["Needs input job task", "Waiting for you", "Updated 6 min ago"],
      ["Paused job task", "Paused by operator", "Paused · 0 of 3 steps"],
    ]);
    const inputCard = vm.columns.next[0]!;
    expect(inputCard.waitsOnOperator).toBe(true);
    expect(vm.attention.some((a) => a.what === "Needs input job task" && a.href === "/jobs/j-input")).toBe(true);
  });

  it("deduplicates Needs attention when one job has multiple open journal tasks and strips thinking tags from streaming liveText", () => {
    const jobSession1 = "agent:ada:subagent:job-j-dup";
    const jobSession2 = "agent:nora:subagent:job-j-dup";
    const board: JournalBoardResponse = {
      ok: true,
      open: [
        makeJournalCard({ id: 1, taskId: "sub-a", sessionKey: jobSession1, status: "active", at: NOW - 5 * MIN, headline: "Subtask A" }),
        makeJournalCard({ id: 2, taskId: "sub-b", sessionKey: jobSession2, status: "active", at: NOW - 4 * MIN, headline: "Subtask B" }),
      ],
      openTotal: 2,
      openTruncated: false,
      doneTodayTotal: 0,
      doneToday: [],
      sevenDays: makeSevenDays(0),
      journalOldestAtMs: NOW - 10 * 86_400_000,
      cacheHit: true,
    };
    const automations: AutomationCard[] = [
      { id: "job:j-dup", kind: "job", bucket: "active", stateKey: "needs_input", title: "Shared job", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 10 * MIN, agentIds: ["ada"], href: "/jobs/j-dup", sourceId: "j-dup" },
    ];
    const vm = buildBoardViewModel({
      board,
      todoSummaries: {},
      conversations: [makeLiveConv("owen", "agent:owen:web:plain", { liveText: "<thinking>internal thought</thinking>Visible answer" })],
      queue: null,
      automations,
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    expect(vm.attention.filter((a) => a.href === "/jobs/j-dup")).toHaveLength(1);
    const owenCard = vm.columns.working.find((c) => c.sessionKey === "agent:owen:web:plain")!;
    expect(owenCard.summary).toBe("Visible answer");
    expect(owenCard.summary).not.toContain("<thinking>");
    expect(vm.openShown).toBe(2);
  });

  it("matches live scale (430 open, 200 sent, 14 running chats with waiting-only and 20-task chats): Working is running only, Next holds the rest ordered with real totals", () => {
    const open: JournalBoardCard[] = [];
    const conversations: ActiveAgentConversation[] = [];
    const todoSummaries: Record<string, SessionTodoSummary> = {};
    let nextId = 1;

    // 1. One running chat holding 20 tasks (2 active + 18 waiting on time) + steps.
    const heavyChat = "agent:lead:web:heavy";
    conversations.push(makeLiveConv("lead", heavyChat, { startedAt: NOW - 4 * MIN }));
    todoSummaries[heavyChat] = { done: 3, total: 5, failed: 0, currentText: "Triage board", currentStatus: "in_progress", hidden: false, updatedAt: NOW - MIN };
    open.push(
      makeJournalCard({ id: nextId++, taskId: "heavy-active-new", sessionKey: heavyChat, status: "active", at: NOW - 2 * MIN, headline: "Heavy newest active" }),
      makeJournalCard({ id: nextId++, taskId: "heavy-active-old", sessionKey: heavyChat, status: "active", at: NOW - 15 * MIN, headline: "Heavy older active" }),
    );
    for (let i = 0; i < 18; i += 1) {
      open.push(
        makeJournalCard({
          id: nextId++,
          taskId: `heavy-wait-${i}`,
          sessionKey: heavyChat,
          status: "waiting",
          at: NOW - (3 + i) * MIN,
          waitsOn: { kind: "time", ref: new Date(NOW + 90 * MIN).toISOString() },
          headline: `Heavy wait ${i}`,
        }),
      );
    }

    // 2. Five more running chats each with one active task.
    for (let i = 0; i < 5; i += 1) {
      const sk = `agent:run-${i}:web:c1`;
      conversations.push(makeLiveConv(`run-${i}`, sk, { startedAt: NOW - (5 + i) * MIN }));
      open.push(makeJournalCard({ id: nextId++, taskId: `run-active-${i}`, sessionKey: sk, status: "active", at: NOW - (5 + i) * MIN, headline: `Running active ${i}` }));
    }

    // 3. Four running chats that have ONLY waiting tasks (one in Checking, three in Next).
    for (let i = 0; i < 4; i += 1) {
      const sk = `agent:waitrun-${i}:web:c1`;
      conversations.push(
        makeLiveConv(`waitrun-${i}`, sk, {
          startedAt: NOW - (6 + i) * MIN,
          session: { sessionKey: sk, title: `Waiting-only runner ${i}` } as never,
          liveText: `Handling reply ${i}`,
        }),
      );
      todoSummaries[sk] = { done: 1, total: 4, failed: 0, hidden: false, currentText: `Live step ${i}`, currentStatus: "in_progress", updatedAt: NOW - MIN };
      open.push(
        makeJournalCard({
          id: nextId++,
          taskId: `waitrun-task-${i}`,
          sessionKey: sk,
          status: "waiting",
          at: NOW - (10 + i) * MIN,
          waitsOn: i === 0 ? { kind: "review", ref: "agent:robin:acp:1" } : { kind: "session", ref: "agent:peer:web:1" },
          headline: `Runner waiting task ${i}`,
        }),
      );
    }

    // 4. Four running chats with no journal tasks at all.
    for (let i = 0; i < 4; i += 1) {
      const sk = `agent:plain-${i}:web:c1`;
      conversations.push(makeLiveConv(`plain-${i}`, sk, { startedAt: NOW - (2 + i) * MIN, session: { sessionKey: sk, title: `Plain chat ${i}` } as never }));
    }

    // 5. Non-running open tasks to fill up to 200 sent: 2 operator questions, 3 Checking, 30 idle active, rest waiting.
    open.push(
      makeJournalCard({ id: nextId++, taskId: "op-old", sessionKey: "agent:op1:web:1", status: "waiting", at: NOW - 40 * MIN, waitsOn: { kind: "question", ref: "q-old" }, headline: "Op old" }),
      makeJournalCard({ id: nextId++, taskId: "op-new", sessionKey: "agent:op2:web:1", status: "waiting", at: NOW - 5 * MIN, waitsOn: { kind: "question", ref: "q-new" }, headline: "Op new" }),
      makeJournalCard({ id: nextId++, taskId: "chk-1", sessionKey: "agent:c1:web:1", status: "waiting", at: NOW - 7 * MIN, waitsOn: { kind: "run", ref: "r1" }, headline: "Check run" }),
      makeJournalCard({ id: nextId++, taskId: "chk-2", sessionKey: "agent:c2:web:1", status: "waiting", at: NOW - 8 * MIN, waitsOn: { kind: "report", ref: "rep1" }, headline: "Check report" }),
      makeJournalCard({ id: nextId++, taskId: "chk-3", sessionKey: "agent:c3:web:1", status: "waiting", at: NOW - 9 * MIN, waitsOn: { kind: "review", ref: "agent:robin:acp:2" }, headline: "Check review" }),
    );
    for (let i = 0; i < 30; i += 1) {
      open.push(makeJournalCard({ id: nextId++, taskId: `idle-active-${i}`, sessionKey: `agent:idle-${i}:web:1`, status: "active", at: NOW - (20 + i) * MIN, headline: `Idle active ${i}` }));
    }
    while (open.length < 200) {
      const idx = open.length;
      open.push(
        makeJournalCard({
          id: nextId++,
          taskId: `wait-bg-${idx}`,
          sessionKey: `agent:bg-${idx}:web:1`,
          status: "waiting",
          at: NOW - (60 + idx) * MIN,
          waitsOn: { kind: "time", ref: new Date(NOW + 120 * MIN).toISOString() },
          headline: `Background wait ${idx}`,
        }),
      );
    }

    const vm = buildBoardViewModel({
      board: { ok: true, open, openTotal: 430, openTruncated: true, doneTodayTotal: 10, doneToday: [], sevenDays: makeSevenDays(10), journalOldestAtMs: NOW - 10 * 86_400_000, cacheHit: true },
      todoSummaries,
      conversations,
      queue: {
        budget: 4,
        reservedInteractive: 1,
        executing: { total: 14, interactive: 14, background: 0 },
        backgroundHeld: false,
        holds: [],
        waiting: [{ class: "interactive", sessionKey: "agent:queued-only:web:1", runId: "rq-scale", enqueuedAtMs: NOW - 12 * MIN, position: 1 }],
      },
      queuedTitles: { "agent:queued-only:web:1": "Queued chat" },
      automations: [
        { id: "job:j-run", kind: "job", bucket: "active", stateKey: "working", title: "Running job", statusLabel: "Running", statusTone: "running", createdAtMs: NOW - 10 * MIN, startedAtMs: NOW - 10 * MIN, agentIds: ["ops"], href: "/jobs/j-run", sourceId: "j-run" },
        { id: "job:j-pause", kind: "job", bucket: "active", stateKey: "paused", title: "Paused job", statusLabel: "Paused", statusTone: "idle", createdAtMs: NOW - 30 * MIN, agentIds: ["ops"], href: "/jobs/j-pause", sourceId: "j-pause" },
      ],
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    // Working = 14 running chats (6 newest active tasks + 4 waiting-only chat cards + 4 plain chat cards) + 1 running job = 15.
    expect(vm.columns.working).toHaveLength(15);
    expect(vm.counts.working).toBe(15);
    expect(vm.columns.working.every((c) => c.isLiveRunning && !c.waitsOnOperator && !c.waitLabel)).toBe(true);
    // Waiting-only runner gets its chat card in Working with steps; its waiting task in Next has no steps.
    const waitRunnerCard = vm.columns.working.find((c) => c.sessionKey === "agent:waitrun-1:web:c1")!;
    expect(waitRunnerCard.title).toBe("Waiting-only runner 1");
    expect(waitRunnerCard.steps?.total).toBe(4);
    expect(vm.columns.next.find((c) => c.id.endsWith(":waitrun-task-1"))?.steps).toBeUndefined();

    // Checking = 4 (3 non-running + 1 waiting-only runner's review task).
    expect(vm.columns.checking).toHaveLength(4);
    expect(vm.counts.checking).toBe(4);

    // Next total = 430 openTotal - 6 working open tasks - 4 checking open tasks + 2 non-task items (1 queued + 1 paused) = 422.
    expect(vm.counts.next).toBe(422);
    expect(vm.columns.next).toHaveLength(192);

    // Next band order: operator questions (newest first) -> queued & paused (newest first) -> "Not running right now" (newest first) -> waiting ones (newest first).
    expect(vm.columns.next.slice(0, 4).map((c) => c.title)).toEqual(["Op new", "Op old", "Queued chat", "Paused job"]);
    expect(vm.columns.next[4]?.title).toBe("Heavy older active");
    expect(vm.columns.next[4]?.summary).toBe("Not running right now");
    expect(vm.columns.next[4]?.steps).toBeUndefined();
    expect(vm.columns.next[5]?.title).toBe("Idle active 0");
    expect(vm.columns.next[5]?.summary).toBe("Not running right now");
    expect(vm.columns.next[35]?.title).toBe("Heavy wait 0");
    expect(vm.columns.next[35]?.summary).toMatch(/^Waiting until /);
  });

  it("keeps Next foot labels honest: 'Ready · N steps' only for unstarted queued work, never begun tasks or waiting-for-operator automations", () => {
    const vm = buildBoardViewModel({
      board: {
        ok: true,
        open: [
          makeJournalCard({ id: 1, taskId: "begun-idle", sessionKey: "agent:a1:web:1", status: "active", at: NOW - 11 * MIN, headline: "Begun idle task" }),
          makeJournalCard({ id: 2, taskId: "begun-wait", sessionKey: "agent:a2:web:1", status: "waiting", at: NOW - 9 * MIN, waitsOn: { kind: "task", ref: "other" }, headline: "Begun waiting task" }),
        ],
        openTotal: 2,
        openTruncated: false,
        doneTodayTotal: 0,
        doneToday: [],
        sevenDays: makeSevenDays(0),
        journalOldestAtMs: NOW - 10 * 86_400_000,
        cacheHit: true,
      },
      todoSummaries: {
        "agent:a1:web:1": { done: 0, total: 5, failed: 0, hidden: false, updatedAt: NOW - MIN },
        "agent:queued:web:1": { done: 0, total: 5, failed: 0, hidden: false, updatedAt: NOW - MIN },
      },
      conversations: [],
      queue: {
        budget: 4,
        reservedInteractive: 1,
        executing: { total: 0, interactive: 0, background: 0 },
        backgroundHeld: false,
        holds: [],
        waiting: [{ class: "interactive", sessionKey: "agent:queued:web:1", runId: "rq-ready", enqueuedAtMs: NOW - 4 * MIN, position: 1 }],
      },
      queuedTitles: { "agent:queued:web:1": "Queued with steps" },
      automations: [
        { id: "job:j-ask", kind: "job", bucket: "active", stateKey: "needs_input", title: "Job waiting on operator", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 7 * MIN, agentIds: ["ops"], href: "/jobs/j-ask", sourceId: "j-ask", progress: { done: 0, total: 5 } },
      ],
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    const byTitle = new Map(vm.columns.next.map((c) => [c.title, c]));
    expect(vm.columns.working).toHaveLength(0);
    expect(byTitle.get("Job waiting on operator")?.footLabel).toBe("0 of 5 steps");
    expect(byTitle.get("Queued with steps")?.footLabel).toBe("Ready · 5 steps");
    expect(byTitle.get("Begun idle task")?.footLabel).toBe("0 of 5 steps");
    expect(byTitle.get("Begun idle task")?.summary).toBe("Not running right now");
    expect(byTitle.get("Begun waiting task")?.footLabel).toBe("Updated 9 min ago");
    expect(byTitle.get("Begun waiting task")?.summary).toBe("Waiting for another task");
    expect(vm.counts.next).toBe(4);
  });

  it("binds each active job to at most one primary task, keeps needs_input alerts over checking waits, and subtracts filtered cron rows from nextTotal", () => {
    const board: JournalBoardResponse = {
      ok: true,
      open: [
        // Running job with 2 active tasks -> only newest stands in Working; older goes to Next without job steps.
        makeJournalCard({ id: 1, taskId: "run-old", sessionKey: "agent:w1:subagent:job-j-multi:1", status: "active", at: NOW - 15 * MIN, headline: "Multi old" }),
        makeJournalCard({ id: 2, taskId: "run-new", sessionKey: "agent:w2:subagent:job-j-multi:2", status: "active", at: NOW - 2 * MIN, headline: "Multi new" }),
        // Running job with only a waiting task -> waiting task goes to Next WITHOUT job steps, auto job stands in Working WITH steps.
        makeJournalCard({ id: 3, taskId: "wait-only", sessionKey: "agent:w3:subagent:job-j-wait:1", status: "waiting", at: NOW - 5 * MIN, waitsOn: { kind: "time", ref: new Date(NOW + 30 * MIN).toISOString() }, headline: "Waiting job subtask" }),
        // needs_input job whose primary task waits on a check run -> stays in Next band 0 ("Waiting for you") + Needs attention.
        makeJournalCard({ id: 4, taskId: "ask-chk", sessionKey: "agent:w4:subagent:job-j-askchk:1", status: "waiting", at: NOW - 4 * MIN, waitsOn: { kind: "run", ref: "whk_1" }, headline: "Ask during check" }),
        // Filtered cron row in board.open -> must not inflate counts.next past nextCards.length.
        makeJournalCard({ id: 5, taskId: "cron-noise", sessionKey: "agent:main:cron:hourly:run:1", status: "active", at: NOW - 1 * MIN, headline: "Cron noise" }),
      ],
      openTotal: 5,
      openTruncated: false,
      doneTodayTotal: 0,
      doneToday: [],
      sevenDays: makeSevenDays(0),
      journalOldestAtMs: NOW - 10 * 86_400_000,
      cacheHit: true,
    };
    const automations: AutomationCard[] = [
      { id: "job:j-multi", kind: "job", bucket: "active", stateKey: "working", title: "Multi job", statusLabel: "Running", statusTone: "running", createdAtMs: NOW - 20 * MIN, startedAtMs: NOW - 20 * MIN, agentIds: ["ops"], href: "/jobs/j-multi", sourceId: "j-multi", progress: { done: 2, total: 4 } },
      { id: "job:j-wait", kind: "job", bucket: "active", stateKey: "working", title: "Wait job", statusLabel: "Running", statusTone: "running", createdAtMs: NOW - 10 * MIN, startedAtMs: NOW - 10 * MIN, agentIds: ["ops"], href: "/jobs/j-wait", sourceId: "j-wait", progress: { done: 1, total: 3 } },
      { id: "job:j-askchk", kind: "job", bucket: "active", stateKey: "needs_input", title: "Ask check job", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 8 * MIN, agentIds: ["ops"], href: "/jobs/j-askchk", sourceId: "j-askchk" },
    ];

    const vm = buildBoardViewModel({
      board,
      todoSummaries: {},
      conversations: [],
      queue: null,
      automations,
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    // Multi job: only Multi new in Working (with steps); Multi old in Next (no steps).
    // Wait job: auto:job:j-wait in Working (with steps); Waiting job subtask in Next (no steps).
    expect(vm.columns.working.map((c) => [c.title, c.steps?.done, c.steps?.total])).toEqual([
      ["Multi new", 2, 4],
      ["Wait job", 1, 3],
    ]);
    expect(vm.columns.checking).toHaveLength(0);
    expect(vm.columns.next.map((c) => [c.title, c.summary, c.steps])).toEqual([
      ["Ask during check", "Waiting for you", undefined],
      ["Multi old", "Not running right now", undefined],
      ["Waiting job subtask", expect.stringMatching(/^Waiting until /), undefined],
    ]);
    expect(vm.attention.some((a) => a.what === "Ask during check" && a.href === "/jobs/j-askchk")).toBe(true);
    // Cron row dropped: counts.next equals 3 (the 3 cards in Next), NOT 4!
    expect(vm.counts.next).toBe(3);
  });

  it("uses gateway nextTotal and checkingTotal when present and falls back cleanly when omitted", () => {
    const baseBoard: JournalBoardResponse = {
      ok: true,
      open: [
        makeJournalCard({ id: 1, taskId: "chk-1", sessionKey: "agent:c1:web:1", status: "waiting", waitsOn: { kind: "run", ref: "whk_1" }, at: NOW - 5 * MIN, headline: "Check 1" }),
        makeJournalCard({ id: 2, taskId: "next-1", sessionKey: "agent:n1:web:1", status: "waiting", waitsOn: { kind: "time", ref: new Date(NOW + 60 * MIN).toISOString() }, at: NOW - 10 * MIN, headline: "Wait 1" }),
      ],
      // 2 sent + 14 unreturned checking + 409 unreturned next = 425 openTotal (checkingTotal 15, nextTotal 410).
      openTotal: 425,
      openTruncated: true,
      doneTodayTotal: 0,
      doneToday: [],
      sevenDays: makeSevenDays(0),
      journalOldestAtMs: NOW - 10 * 86_400_000,
      cacheHit: true,
    };
    const automations: AutomationCard[] = [
      { id: "job:j-rev", kind: "job", bucket: "active", stateKey: "needs_input", title: "Review job", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 8 * MIN, agentIds: ["lead"], href: "/jobs/j-rev", sourceId: "j-rev", pendingReview: true },
      { id: "job:j-pause", kind: "job", bucket: "active", stateKey: "paused", title: "Paused job", statusLabel: "Paused", statusTone: "idle", createdAtMs: NOW - 12 * MIN, agentIds: ["ops"], href: "/jobs/j-pause", sourceId: "j-pause" },
    ];

    const withTotals = buildBoardViewModel({
      board: { ...baseBoard, nextTotal: 410, checkingTotal: 15 },
      todoSummaries: {},
      conversations: [],
      queue: null,
      automations,
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });
    // checkingTotal (15) + standalone pendingReview job (1) = 16; nextTotal (410) + standalone paused job (1) = 411.
    expect(withTotals.counts.checking).toBe(16);
    expect(withTotals.counts.next).toBe(411);

    const withoutTotals = buildBoardViewModel({
      board: baseBoard,
      todoSummaries: {},
      conversations: [],
      queue: null,
      automations,
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });
    // Fallback without gateway totals: Checking = sent checking cards (2); Next = 2 + (425 - 2) = 425.
    expect(withoutTotals.counts.checking).toBe(2);
    expect(withoutTotals.counts.next).toBe(425);
  });

  it("handles start/stop drift, job-join column shifts, and mixed-case session keys without double-counting or phantom remainders", () => {
    // Non-truncated board where gateway saw 0 running (nextTotal: 3, checkingTotal: 1),
    // but since then:
    // - t-started (mixed-case key) started running in conversations -> moves Next -> Working
    // - t-revjob joined a pendingReview job -> moves Next -> Checking
    // - t-askchk (waiting on run) joined a needs_input job -> moves Checking -> Next
    const board: JournalBoardResponse = {
      ok: true,
      open: [
        makeJournalCard({ id: 1, taskId: "t-started", sessionKey: "agent:Ada:web:C1", status: "active", at: NOW - 3 * MIN, headline: "Started mixed case" }),
        makeJournalCard({ id: 2, taskId: "t-revjob", sessionKey: "agent:ops:subagent:job-j-rev2:1", status: "active", at: NOW - 4 * MIN, headline: "Idle active joined review" }),
        makeJournalCard({ id: 3, taskId: "t-askchk", sessionKey: "agent:ops:subagent:job-j-ask2:1", status: "waiting", waitsOn: { kind: "run", ref: "whk_2" }, at: NOW - 5 * MIN, headline: "Check joined needs_input" }),
        makeJournalCard({ id: 4, taskId: "t-idle", sessionKey: "agent:n1:web:1", status: "waiting", waitsOn: { kind: "time", ref: new Date(NOW + 60 * MIN).toISOString() }, at: NOW - 6 * MIN, headline: "Ordinary wait" }),
      ],
      openTotal: 4,
      openTruncated: false,
      nextTotal: 3,
      checkingTotal: 1,
      doneTodayTotal: 0,
      doneToday: [],
      sevenDays: makeSevenDays(0),
      journalOldestAtMs: NOW - 10 * 86_400_000,
      cacheHit: true,
    };
    const automations: AutomationCard[] = [
      { id: "job:j-rev2", kind: "job", bucket: "active", stateKey: "needs_input", title: "Review job 2", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 8 * MIN, agentIds: ["ops"], href: "/jobs/j-rev2", sourceId: "j-rev2", pendingReview: true },
      { id: "job:j-ask2", kind: "job", bucket: "active", stateKey: "needs_input", title: "Ask job 2", statusLabel: "Needs input", statusTone: "input", createdAtMs: NOW - 9 * MIN, agentIds: ["ops"], href: "/jobs/j-ask2", sourceId: "j-ask2" },
    ];

    const vm = buildBoardViewModel({
      board,
      todoSummaries: { "agent:ADA:web:c1": { done: 2, total: 5, failed: 0, hidden: false, currentText: "Step 3", currentStatus: "in_progress", updatedAt: NOW - MIN } },
      conversations: [makeLiveConv("ada", "agent:ada:web:c1")],
      queue: null,
      automations,
      agentsById: new Map(),
      systemAlerts: [],
      nowMs: NOW,
    });

    // Mixed-case key matched into 1 Working card with steps (no duplicate session: card, no leftover Next card).
    expect(vm.columns.working.map((c) => [c.title, c.steps?.done, c.steps?.total])).toEqual([["Started mixed case", 2, 5]]);
    expect(vm.counts.working).toBe(1);
    // Checking holds only t-revjob (t-askchk moved to Next; checkingTotal is 1, NOT 2 or phantom).
    expect(vm.columns.checking.map((c) => c.title)).toEqual(["Idle active joined review"]);
    expect(vm.counts.checking).toBe(1);
    // Next holds t-askchk + t-idle with exact count 2 (no phantom "and N older").
    expect(vm.columns.next.map((c) => c.title)).toEqual(["Check joined needs_input", "Ordinary wait"]);
    expect(vm.counts.next).toBe(2);
  });
});
