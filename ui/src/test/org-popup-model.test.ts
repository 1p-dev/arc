import { describe, expect, it } from "vitest";
import { fallbackHeadline, rowHeadline } from "@/components/org-popup/org-headline";
import {
  SILENT_STUCK_MS,
  WAITING_STUCK_MS,
  divisionNamesOf,
  isAtWork,
  justFinishedOf,
  nameOf,
  plainHeadline,
  runStartsOf,
  stateOf,
  stuckStateOf,
  workingGroupsOf,
  workingSummaryOf,
} from "@/components/org-popup/org-model";
import { ADA, DIVISIONS, ENTRIES, HAWK, LUMI, MAI, MIN, NOW, SESSIONS, WREN, journalEntry, session, snapshot } from "./org-popup-fixtures";

describe("chat names and plain headlines", () => {
  it("names a session by title, role label, description, first line, or agent without exposing machine ids", () => {
    const names = divisionNamesOf(SESSIONS, DIVISIONS);
    expect(nameOf(session("a", { title: "Inbox reply bar" }), names)).toBe("Inbox reply bar");
    expect(nameOf(session("a", { title: null, label: "ops-abcdef012345:lead" }), names)).toBe("Ops lead");
    expect(nameOf(session("a", { title: null, label: "agent:main:subagent:a2a-abcdef12", description: "Review open threads" }), names)).toBe("Review open threads");
    expect(nameOf(session("a", { title: null, label: "team-chat-deadbeef1234", firstLine: "Check the queue" }), names)).toBe("Check the queue");
    expect(nameOf(session("a", { title: null, label: "agent:record-keeper:subagent:1", agentId: "record-keeper" }), names)).toBe("record-keeper chat");
  });

  it("drops commit hashes and PR references from plain headlines", () => {
    expect(plainHeadline("Wiring quick reply buttons")).toBe("Wiring quick reply buttons");
    expect(plainHeadline("Merged 1p-dev/arc#1401 into main")).toBe("");
    expect(plainHeadline("Checked a8ae00d6b1 on runner")).toBe("");
    expect(fallbackHeadline("First sentence here. Second sentence follows.")).toBe("First sentence here.");
    expect(rowHeadline("Short title", "Longer note")).toBe("Short title");
  });
});

describe("working now grouping, durations, and stuck detection", () => {
  it("groups running chats under their lead with status lines, elapsed durations, and stuck flags", () => {
    const view = workingGroupsOf(snapshot(), NOW);
    expect(view.totalWorking).toBe(2);
    expect(view.stuckCount).toBe(1);
    expect(view.groups.map((g) => g.leadName)).toEqual(["Arc UI lead", "Arc Runtime lead"]);

    const uiItem = view.groups[0].items[0];
    expect(uiItem).toMatchObject({
      key: ADA,
      name: "Inbox reply bar",
      statusLine: "Wiring quick reply buttons into thread",
      elapsedMs: 8 * MIN,
      stuck: false,
      stuckLabel: null,
    });

    const runtimeItem = view.groups[1].items[0];
    expect(runtimeItem).toMatchObject({
      key: HAWK,
      name: "Session compaction checks",
      statusLine: "Waiting on test runner lock",
      elapsedMs: 42 * MIN,
      stuck: true,
      stuckLabel: "Waiting",
    });
  });

  it("excludes harness chats whose latest entry completed with no newer runtime start row", () => {
    const finishedHarness = session("agent:codex:acp:done", {
      parentKey: LUMI,
      depth: 2,
      title: "Finished harness",
      state: "running",
      latestEntry: {
        id: 200,
        at: NOW - 5 * MIN,
        kind: "status",
        status: "completed",
        taskId: "done-task",
        note: "All checks green.",
      },
    });
    const starts = runStartsOf([
      journalEntry({ id: 199, at: NOW - 20 * MIN, sessionKey: finishedHarness.key, status: "active", runtime: true }),
    ]);
    expect(isAtWork(finishedHarness, starts)).toBe(false);

    const restartedStarts = runStartsOf([
      journalEntry({ id: 201, at: NOW - 2 * MIN, sessionKey: finishedHarness.key, status: "active", runtime: true }),
    ]);
    expect(isAtWork(finishedHarness, restartedStarts)).toBe(true);
  });

  it("flags paused, blocked, waiting too long, and long-silent chats as stuck", () => {
    expect(stuckStateOf(session("a", { state: "paused", pauseReason: "disk" }), NOW)).toEqual({ stuck: true, label: "Paused" });
    expect(
      stuckStateOf(
        session("a", {
          state: "running",
          latestEntry: { id: 1, at: NOW - 2 * MIN, kind: "status", status: "blocked", taskId: "x", note: "Blocked" },
        }),
        NOW,
      ),
    ).toEqual({ stuck: true, label: "Blocked" });
    expect(
      stuckStateOf(
        session("a", {
          state: "running",
          latestEntry: { id: 1, at: NOW - WAITING_STUCK_MS, kind: "status", status: "waiting", taskId: "x", note: "Waiting" },
        }),
        NOW,
      ),
    ).toEqual({ stuck: true, label: "Waiting" });
    expect(
      stuckStateOf(
        session("a", {
          state: "running",
          latestEntry: { id: 1, at: NOW - (WAITING_STUCK_MS - MIN), kind: "status", status: "waiting", taskId: "x", note: "Brief wait" },
          lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
        }),
        NOW,
      ),
    ).toEqual({ stuck: false, label: null });
    expect(
      stuckStateOf(
        session("a", {
          state: "running",
          lastActiveAt: new Date(NOW - SILENT_STUCK_MS).toISOString(),
        }),
        NOW,
      ),
    ).toEqual({ stuck: true, label: "Stuck" });
  });

  it("computes trigger summary counts", () => {
    expect(workingSummaryOf(null, NOW)).toEqual({ working: 0, stuck: 0 });
    expect(workingSummaryOf(snapshot(), NOW)).toEqual({ working: 2, stuck: 1 });
    expect(stateOf(session("a", { state: "running" }))).toBe("running");
  });
});

describe("just finished completed tasks and milestones", () => {
  it("returns the latest three completed non-step entries, deduplicated by taskId, marking milestones", () => {
    const withDupAndStep = snapshot({
      entries: [
        ...ENTRIES,
        journalEntry({
          id: 99,
          at: NOW - 20 * MIN,
          sessionKey: ADA,
          status: "completed",
          scale: "task",
          taskId: "sidebar-helpers",
          headline: "Earlier duplicate completion",
        }),
        journalEntry({
          id: 106,
          at: NOW - 5 * MIN,
          sessionKey: ADA,
          status: "completed",
          scale: "step",
          taskId: "tiny-step",
          headline: "Micro step should be skipped",
        }),
        journalEntry({
          id: 107,
          at: NOW - 4 * MIN,
          sessionKey: ADA,
          status: "completed",
          scale: "task",
          runtime: true,
          headline: "Runtime row should be skipped",
        }),
        journalEntry({
          id: 90,
          at: NOW - 120 * MIN,
          sessionKey: WREN,
          status: "completed",
          scale: "task",
          taskId: "fourth-item",
          headline: "Fourth older task",
        }),
      ],
    });

    const items = justFinishedOf(withDupAndStep, 3);
    expect(items.map((item) => ({ title: item.title, division: item.division, milestone: item.milestone }))).toEqual([
      { title: "Sidebar shows four helpers before More", division: "Arc UI", milestone: false },
      { title: "Activity feed grouped by day", division: "Arc UI", milestone: false },
      { title: "Unified inbox ready for review", division: "Arc Runtime", milestone: true },
    ]);
  });
});
