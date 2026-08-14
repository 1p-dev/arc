import { describe, expect, it } from "vitest";
import {
  countActiveDescendantRunsSinceFromRuns,
  countActiveRunsForSessionFromRuns,
  countPendingDescendantRunsExcludingRunFromRuns,
  countPendingDescendantRunsFromRuns,
  indexLatestRunByChildSessionFromRuns,
  indexRunsByControllerFromRuns,
  isStaleNeverEndedRun,
  listActiveDescendantRunsSinceFromRuns,
  listRunsForControllerFromRuns,
  listRunsForRequesterFromRuns,
  resolveRequesterForChildSessionFromRuns,
  shouldIgnorePostCompletionAnnounceForSessionFromRuns,
} from "./subagent-registry-queries.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

function makeRun(overrides: Partial<SubagentRunRecord>): SubagentRunRecord {
  const runId = overrides.runId ?? "run-default";
  const childSessionKey = overrides.childSessionKey ?? `agent:main:subagent:${runId}`;
  const requesterSessionKey = overrides.requesterSessionKey ?? "agent:main:main";
  return {
    runId,
    childSessionKey,
    requesterSessionKey,
    requesterDisplayKey: requesterSessionKey,
    task: "test task",
    cleanup: "keep",
    createdAt: overrides.createdAt ?? 1,
    ...overrides,
  };
}

function toRunMap(runs: SubagentRunRecord[]): Map<string, SubagentRunRecord> {
  return new Map(runs.map((run) => [run.runId, run]));
}

describe("bulk relationship indexes stay in lockstep with the per-key queries", () => {
  // A varied map: two controllers (one via controllerSessionKey, one falling
  // back to requesterSessionKey), a child with ended + newer active + newest
  // ended runs (selection must pick the active one), a run with an empty
  // child key, and an interleaved controller order.
  const runs = toRunMap([
    makeRun({
      runId: "run-a1",
      childSessionKey: "agent:main:subagent:a1",
      controllerSessionKey: "agent:main:main",
      createdAt: 10,
    }),
    makeRun({
      runId: "run-b1",
      childSessionKey: "agent:main:subagent:b1",
      requesterSessionKey: "agent:main:subagent:parent",
      createdAt: 20,
      endedAt: 25,
    }),
    makeRun({
      runId: "run-a2-ended-old",
      childSessionKey: "agent:main:subagent:a2",
      controllerSessionKey: "agent:main:main",
      createdAt: 30,
      endedAt: 35,
    }),
    makeRun({
      runId: "run-a2-active",
      childSessionKey: "agent:main:subagent:a2",
      controllerSessionKey: "agent:main:main",
      createdAt: 40,
    }),
    makeRun({
      runId: "run-a2-ended-new",
      childSessionKey: "agent:main:subagent:a2",
      controllerSessionKey: "agent:main:main",
      createdAt: 50,
      endedAt: 55,
    }),
    makeRun({
      runId: "run-empty-child",
      childSessionKey: "",
      controllerSessionKey: "agent:main:main",
      createdAt: 60,
    }),
  ]);

  it("groups runs by controller identically to the per-key filter", () => {
    const index = indexRunsByControllerFromRuns(runs);
    for (const controller of ["agent:main:main", "agent:main:subagent:parent", "agent:missing"]) {
      expect(index.get(controller) ?? []).toEqual(listRunsForControllerFromRuns(runs, controller));
    }
  });

  it("selects the same run per child key as getSubagentRunByChildSessionKey (active beats newer ended)", () => {
    const index = indexLatestRunByChildSessionFromRuns(runs);
    expect(index.get("agent:main:subagent:a1")?.runId).toBe("run-a1");
    expect(index.get("agent:main:subagent:b1")?.runId).toBe("run-b1");
    // The active run wins over the ended run with the larger createdAt.
    expect(index.get("agent:main:subagent:a2")?.runId).toBe("run-a2-active");
    expect(index.has("")).toBe(false);
    expect(index.has("agent:missing")).toBe(false);
  });
});

describe("subagent registry query regressions", () => {
  it("regression descendant count gating, pending descendants block announce until cleanup completion is recorded", () => {
    // Regression guard: parent announce must defer while any descendant cleanup is still pending.
    const parentSessionKey = "agent:main:subagent:parent";
    const runs = toRunMap([
      makeRun({
        runId: "run-parent",
        childSessionKey: parentSessionKey,
        requesterSessionKey: "agent:main:main",
        endedAt: 100,
        cleanupCompletedAt: undefined,
      }),
      makeRun({
        runId: "run-child-fast",
        childSessionKey: `${parentSessionKey}:subagent:fast`,
        requesterSessionKey: parentSessionKey,
        endedAt: 110,
        cleanupCompletedAt: 120,
      }),
      makeRun({
        runId: "run-child-slow",
        childSessionKey: `${parentSessionKey}:subagent:slow`,
        requesterSessionKey: parentSessionKey,
        endedAt: 115,
        cleanupCompletedAt: undefined,
      }),
    ]);

    expect(countPendingDescendantRunsFromRuns(runs, parentSessionKey)).toBe(1);

    runs.set(
      "run-parent",
      makeRun({
        runId: "run-parent",
        childSessionKey: parentSessionKey,
        requesterSessionKey: "agent:main:main",
        endedAt: 100,
        cleanupCompletedAt: 130,
      }),
    );
    runs.set(
      "run-child-slow",
      makeRun({
        runId: "run-child-slow",
        childSessionKey: `${parentSessionKey}:subagent:slow`,
        requesterSessionKey: parentSessionKey,
        endedAt: 115,
        cleanupCompletedAt: 131,
      }),
    );

    expect(countPendingDescendantRunsFromRuns(runs, parentSessionKey)).toBe(0);
  });

  it("regression nested parallel counting, traversal includes child and grandchildren pending states", () => {
    // Regression guard: nested fan-out once under-counted grandchildren and announced too early.
    const parentSessionKey = "agent:main:subagent:parent-nested";
    const middleSessionKey = `${parentSessionKey}:subagent:middle`;
    const runs = toRunMap([
      makeRun({
        runId: "run-middle",
        childSessionKey: middleSessionKey,
        requesterSessionKey: parentSessionKey,
        endedAt: 200,
        cleanupCompletedAt: undefined,
      }),
      makeRun({
        runId: "run-middle-a",
        childSessionKey: `${middleSessionKey}:subagent:a`,
        requesterSessionKey: middleSessionKey,
        endedAt: 210,
        cleanupCompletedAt: 215,
      }),
      makeRun({
        runId: "run-middle-b",
        childSessionKey: `${middleSessionKey}:subagent:b`,
        requesterSessionKey: middleSessionKey,
        endedAt: 211,
        cleanupCompletedAt: undefined,
      }),
    ]);

    expect(countPendingDescendantRunsFromRuns(runs, parentSessionKey)).toBe(2);
    expect(countPendingDescendantRunsFromRuns(runs, middleSessionKey)).toBe(1);
  });

  it("regression excluding current run, countPendingDescendantRunsExcludingRun keeps sibling gating intact", () => {
    // Regression guard: excluding the currently announcing run must not hide sibling pending work.
    const runs = toRunMap([
      makeRun({
        runId: "run-self",
        childSessionKey: "agent:main:subagent:self",
        requesterSessionKey: "agent:main:main",
        endedAt: 100,
        cleanupCompletedAt: undefined,
      }),
      makeRun({
        runId: "run-sibling",
        childSessionKey: "agent:main:subagent:sibling",
        requesterSessionKey: "agent:main:main",
        endedAt: 101,
        cleanupCompletedAt: undefined,
      }),
    ]);

    expect(
      countPendingDescendantRunsExcludingRunFromRuns(runs, "agent:main:main", "run-self"),
    ).toBe(1);
    expect(
      countPendingDescendantRunsExcludingRunFromRuns(runs, "agent:main:main", "run-sibling"),
    ).toBe(1);
  });

  it("counts ended orchestrators with pending descendants as active", () => {
    const parentSessionKey = "agent:main:subagent:orchestrator";
    const runs = toRunMap([
      makeRun({
        runId: "run-parent-ended",
        childSessionKey: parentSessionKey,
        requesterSessionKey: "agent:main:main",
        endedAt: 100,
        cleanupCompletedAt: undefined,
      }),
      makeRun({
        runId: "run-child-active",
        childSessionKey: `${parentSessionKey}:subagent:child`,
        requesterSessionKey: parentSessionKey,
      }),
    ]);

    expect(countActiveRunsForSessionFromRuns(runs, "agent:main:main")).toBe(1);

    runs.set(
      "run-child-active",
      makeRun({
        runId: "run-child-active",
        childSessionKey: `${parentSessionKey}:subagent:child`,
        requesterSessionKey: parentSessionKey,
        endedAt: 150,
        cleanupCompletedAt: 160,
      }),
    );

    expect(countActiveRunsForSessionFromRuns(runs, "agent:main:main")).toBe(0);
  });

  it("scopes direct child listings to the requester run window when requesterRunId is provided", () => {
    const requesterSessionKey = "agent:main:subagent:orchestrator";
    const runs = toRunMap([
      makeRun({
        runId: "run-parent-old",
        childSessionKey: requesterSessionKey,
        requesterSessionKey: "agent:main:main",
        createdAt: 100,
        startedAt: 100,
        endedAt: 150,
      }),
      makeRun({
        runId: "run-parent-current",
        childSessionKey: requesterSessionKey,
        requesterSessionKey: "agent:main:main",
        createdAt: 200,
        startedAt: 200,
        endedAt: 260,
      }),
      makeRun({
        runId: "run-child-stale",
        childSessionKey: `${requesterSessionKey}:subagent:stale`,
        requesterSessionKey,
        createdAt: 130,
      }),
      makeRun({
        runId: "run-child-current-a",
        childSessionKey: `${requesterSessionKey}:subagent:current-a`,
        requesterSessionKey,
        createdAt: 210,
      }),
      makeRun({
        runId: "run-child-current-b",
        childSessionKey: `${requesterSessionKey}:subagent:current-b`,
        requesterSessionKey,
        createdAt: 220,
      }),
      makeRun({
        runId: "run-child-future",
        childSessionKey: `${requesterSessionKey}:subagent:future`,
        requesterSessionKey,
        createdAt: 270,
      }),
    ]);

    const scoped = listRunsForRequesterFromRuns(runs, requesterSessionKey, {
      requesterRunId: "run-parent-current",
    });
    const scopedRunIds = scoped.map((entry) => entry.runId).toSorted();

    expect(scopedRunIds).toEqual(["run-child-current-a", "run-child-current-b"]);
  });

  it("regression post-completion gating, run-mode sessions ignore late announces after cleanup completes", () => {
    // Regression guard: late descendant announces must not reopen run-mode sessions
    // once their own completion cleanup has fully finished.
    const childSessionKey = "agent:main:subagent:orchestrator";
    const runs = toRunMap([
      makeRun({
        runId: "run-older",
        childSessionKey,
        requesterSessionKey: "agent:main:main",
        createdAt: 1,
        endedAt: 10,
        cleanupCompletedAt: 11,
        spawnMode: "run",
      }),
      makeRun({
        runId: "run-latest",
        childSessionKey,
        requesterSessionKey: "agent:main:main",
        createdAt: 2,
        endedAt: 20,
        cleanupCompletedAt: 21,
        spawnMode: "run",
      }),
    ]);

    expect(shouldIgnorePostCompletionAnnounceForSessionFromRuns(runs, childSessionKey)).toBe(true);
  });

  it("keeps run-mode orchestrators announce-eligible while waiting on child completions", () => {
    const parentSessionKey = "agent:main:subagent:orchestrator";
    const childOneSessionKey = `${parentSessionKey}:subagent:child-one`;
    const childTwoSessionKey = `${parentSessionKey}:subagent:child-two`;

    const runs = toRunMap([
      makeRun({
        runId: "run-parent",
        childSessionKey: parentSessionKey,
        requesterSessionKey: "agent:main:main",
        createdAt: 1,
        endedAt: 100,
        cleanupCompletedAt: undefined,
        spawnMode: "run",
      }),
      makeRun({
        runId: "run-child-one",
        childSessionKey: childOneSessionKey,
        requesterSessionKey: parentSessionKey,
        createdAt: 2,
        endedAt: 110,
        cleanupCompletedAt: undefined,
      }),
      makeRun({
        runId: "run-child-two",
        childSessionKey: childTwoSessionKey,
        requesterSessionKey: parentSessionKey,
        createdAt: 3,
        endedAt: 111,
        cleanupCompletedAt: undefined,
      }),
    ]);

    expect(resolveRequesterForChildSessionFromRuns(runs, childOneSessionKey)).toMatchObject({
      requesterSessionKey: parentSessionKey,
    });
    expect(resolveRequesterForChildSessionFromRuns(runs, childTwoSessionKey)).toMatchObject({
      requesterSessionKey: parentSessionKey,
    });
    expect(shouldIgnorePostCompletionAnnounceForSessionFromRuns(runs, parentSessionKey)).toBe(
      false,
    );

    runs.set(
      "run-child-one",
      makeRun({
        runId: "run-child-one",
        childSessionKey: childOneSessionKey,
        requesterSessionKey: parentSessionKey,
        createdAt: 2,
        endedAt: 110,
        cleanupCompletedAt: 120,
      }),
    );
    runs.set(
      "run-child-two",
      makeRun({
        runId: "run-child-two",
        childSessionKey: childTwoSessionKey,
        requesterSessionKey: parentSessionKey,
        createdAt: 3,
        endedAt: 111,
        cleanupCompletedAt: 121,
      }),
    );

    const childThreeSessionKey = `${parentSessionKey}:subagent:child-three`;
    runs.set(
      "run-child-three",
      makeRun({
        runId: "run-child-three",
        childSessionKey: childThreeSessionKey,
        requesterSessionKey: parentSessionKey,
        createdAt: 4,
      }),
    );

    expect(resolveRequesterForChildSessionFromRuns(runs, childThreeSessionKey)).toMatchObject({
      requesterSessionKey: parentSessionKey,
    });
    expect(shouldIgnorePostCompletionAnnounceForSessionFromRuns(runs, parentSessionKey)).toBe(
      false,
    );

    runs.set(
      "run-child-three",
      makeRun({
        runId: "run-child-three",
        childSessionKey: childThreeSessionKey,
        requesterSessionKey: parentSessionKey,
        createdAt: 4,
        endedAt: 122,
        cleanupCompletedAt: 123,
      }),
    );

    runs.set(
      "run-parent",
      makeRun({
        runId: "run-parent",
        childSessionKey: parentSessionKey,
        requesterSessionKey: "agent:main:main",
        createdAt: 1,
        endedAt: 100,
        cleanupCompletedAt: 130,
        spawnMode: "run",
      }),
    );

    expect(shouldIgnorePostCompletionAnnounceForSessionFromRuns(runs, parentSessionKey)).toBe(true);
  });

  it("regression post-completion gating, session-mode sessions keep accepting follow-up announces", () => {
    // Regression guard: persistent session-mode orchestrators must continue receiving child completions.
    const childSessionKey = "agent:main:subagent:orchestrator-session";
    const runs = toRunMap([
      makeRun({
        runId: "run-session",
        childSessionKey,
        requesterSessionKey: "agent:main:main",
        createdAt: 3,
        endedAt: 30,
        spawnMode: "session",
      }),
    ]);

    expect(shouldIgnorePostCompletionAnnounceForSessionFromRuns(runs, childSessionKey)).toBe(false);
  });
});

describe("run-scoped active descendant queries (zombie exclusion)", () => {
  const cron = "agent:main:cron:d51b7ff4";
  const runStartedAt = 10_000;

  it("excludes a stale pre-run orphan (endedAt:null) but keeps an in-run active descendant", () => {
    // This is the reported wedge: a 2-month-old orphan with endedAt:null left by a
    // prior run. The unscoped count/list would treat it as active and the cron
    // finaliser would await it until the job timeout. Run-scoping must drop it.
    const runs = toRunMap([
      makeRun({
        runId: "run-zombie",
        childSessionKey: `${cron}:subagent:zombie`,
        requesterSessionKey: cron,
        createdAt: 1, // months before this run; no endedAt → orphan
      }),
      makeRun({
        runId: "run-fresh",
        childSessionKey: `${cron}:subagent:fresh`,
        requesterSessionKey: cron,
        createdAt: runStartedAt + 5, // spawned during this run
      }),
    ]);

    expect(countActiveDescendantRunsSinceFromRuns(runs, cron, runStartedAt)).toBe(1);
    expect(
      listActiveDescendantRunsSinceFromRuns(runs, cron, runStartedAt).map((r) => r.runId),
    ).toEqual(["run-fresh"]);
  });

  it("excludes ended descendants even when they started during this run", () => {
    const runs = toRunMap([
      makeRun({
        runId: "run-done",
        childSessionKey: `${cron}:subagent:done`,
        requesterSessionKey: cron,
        createdAt: runStartedAt + 5,
        endedAt: runStartedAt + 50,
      }),
      makeRun({
        runId: "run-active",
        childSessionKey: `${cron}:subagent:active`,
        requesterSessionKey: cron,
        createdAt: runStartedAt + 5,
      }),
    ]);

    expect(countActiveDescendantRunsSinceFromRuns(runs, cron, runStartedAt)).toBe(1);
  });

  it("falls back to createdAt when startedAt is absent, and lets startedAt take precedence", () => {
    const runs = toRunMap([
      // No startedAt: createdAt (in window) decides → included.
      makeRun({
        runId: "run-no-started",
        childSessionKey: `${cron}:subagent:no-started`,
        requesterSessionKey: cron,
        createdAt: runStartedAt + 5,
      }),
      // startedAt well before the window even though createdAt is in window:
      // a resumed/restored zombie. startedAt takes precedence → excluded.
      makeRun({
        runId: "run-old-started",
        childSessionKey: `${cron}:subagent:old-started`,
        requesterSessionKey: cron,
        createdAt: runStartedAt + 5,
        startedAt: 1_000,
      }),
    ]);

    expect(
      listActiveDescendantRunsSinceFromRuns(runs, cron, runStartedAt).map((r) => r.runId),
    ).toEqual(["run-no-started"]);
  });

  it("admits a descendant registered just inside the tolerance window but not one before it", () => {
    const runs = toRunMap([
      makeRun({
        runId: "run-within-tolerance",
        childSessionKey: `${cron}:subagent:within`,
        requesterSessionKey: cron,
        createdAt: runStartedAt - 1_000, // within the 2s race tolerance
      }),
      makeRun({
        runId: "run-before-tolerance",
        childSessionKey: `${cron}:subagent:before`,
        requesterSessionKey: cron,
        createdAt: runStartedAt - 5_000, // beyond tolerance → excluded
      }),
    ]);

    expect(
      listActiveDescendantRunsSinceFromRuns(runs, cron, runStartedAt).map((r) => r.runId),
    ).toEqual(["run-within-tolerance"]);
  });
});

describe("isStaleNeverEndedRun (self-heal reaper predicate)", () => {
  const processStartMs = 1_000_000_000;
  const maxLifetimeMs = 24 * 60 * 60_000; // 24h

  it("reaps a never-ended record started before boot and older than the lifetime cap", () => {
    const entry = makeRun({ runId: "run-zombie", createdAt: 1_000, startedAt: 1_000 });
    const now = processStartMs + maxLifetimeMs + 1; // start (1_000) is far older than the cap
    expect(isStaleNeverEndedRun(entry, { now, processStartMs, maxLifetimeMs })).toBe(true);
  });

  it("never reaps a run started by the current process (start >= boot), however old", () => {
    const entry = makeRun({ runId: "run-current", createdAt: processStartMs + 50 });
    const now = processStartMs + 50 + maxLifetimeMs * 10; // implausibly old, but current-process
    expect(isStaleNeverEndedRun(entry, { now, processStartMs, maxLifetimeMs })).toBe(false);
  });

  it("does not reap a pre-boot record that has not yet outlived the cap", () => {
    const entry = makeRun({ runId: "run-young", createdAt: 1_000, startedAt: 1_000 });
    const now = 1_000 + maxLifetimeMs - 1; // still within the lifetime window
    expect(isStaleNeverEndedRun(entry, { now, processStartMs, maxLifetimeMs })).toBe(false);
  });

  it("never reaps an already-ended record", () => {
    const entry = makeRun({ runId: "run-done", createdAt: 1_000, endedAt: 2_000 });
    const now = processStartMs + maxLifetimeMs * 100;
    expect(isStaleNeverEndedRun(entry, { now, processStartMs, maxLifetimeMs })).toBe(false);
  });

  it("falls back to createdAt when startedAt is absent", () => {
    const entry = makeRun({ runId: "run-no-started", createdAt: 1_000 });
    const now = processStartMs + maxLifetimeMs + 1;
    expect(isStaleNeverEndedRun(entry, { now, processStartMs, maxLifetimeMs })).toBe(true);
  });
});
