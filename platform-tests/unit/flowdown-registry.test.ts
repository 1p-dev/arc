/**
 * Integration tests for the Flowdown registry (flow_runs / flow_events
 * tables + applyTransition contract).
 *
 * These tests use a throwaway SQLite database via setDbPathForTests()
 * so they never touch the real orchestration.db. They drive the
 * registry directly: createRun, applyTransition, getRun, listEvents,
 * getRunTree.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createRun,
  countRuns,
  applyTransition,
  getRun,
  listEvents,
  listRuns,
  getActiveRuns,
  getChildRunIds,
  getRunTree,
} from "../../runtime/src/flowdown/store/runs.js";
import type { PlannedTransition } from "../../runtime/src/flowdown/store/runs.js";
import type { FlowRun } from "../../runtime/src/flowdown/lib/types.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-registry-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function createTestRun(overrides: Partial<Parameters<typeof createRun>[0]> = {}): FlowRun {
  return createRun({
    flowName: "registry-test",
    flowPath: "/tmp/registry-test.flow.md",
    inputs: { foo: "bar" },
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
    // Required since cd131e99f (project-owned skills): every run belongs to a
    // project, and flow_runs.projectId is NOT NULL. Overridable, because the
    // listRuns cases below filter on canonical project identity.
    projectId: "proj_test",
    ...overrides,
  });
}

describe("createRun", () => {
  it("persists a new run with the expected defaults", () => {
    const run = createTestRun();
    expect(run.id).toBeTruthy();
    expect(run.status).toBe("running");
    expect(run.depth).toBe(0);
    expect(run.parentRunId).toBeNull();
    expect(run.inputs).toEqual({ foo: "bar" });
    expect(run.eventCount).toBe(0);

    const loaded = getRun(run.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(run.id);
    expect(loaded!.flowName).toBe("registry-test");
  });

  it("enforces unique sessionId across runs", () => {
    const sid = "sess_conflict";
    createTestRun({ sessionId: sid });
    expect(() => createTestRun({ sessionId: sid })).toThrow();
  });

  it("persists parent relationship", () => {
    const parent = createTestRun({ sessionId: "sess_parent" });
    const child = createTestRun({
      sessionId: "sess_child",
      parentRunId: parent.id,
      callerStep: "Dispatch",
      depth: 1,
    });
    expect(child.parentRunId).toBe(parent.id);
    expect(child.depth).toBe(1);
    const loaded = getRun(child.id);
    expect(loaded!.parentRunId).toBe(parent.id);
    expect(loaded!.callerStep).toBe("Dispatch");
  });
});

describe("applyTransition", () => {
  it("atomically updates the run snapshot and appends events", async () => {
    const run = createTestRun();
    const plan: PlannedTransition = {
      runAfter: {
        ...run,
        status: "running",
        currentStep: "First",
        activeDispatchId: "d_abc123def456",
        currentAttempt: 1,
        steps: {
          First: {
            name: "First",
            status: "running",
            attempts: 1,
            activeDispatchId: "d_abc123def456",
          },
        },
      },
      events: [
        { kind: "run_started", triggeredBy: "test" },
        { kind: "step_dispatched", step: "First", attemptNo: 1, dispatchId: "d_abc123def456" },
      ],
    };

    const updated = await applyTransition(run.id, () => plan);

    expect(updated.currentStep).toBe("First");
    expect(updated.activeDispatchId).toBe("d_abc123def456");
    expect(updated.eventCount).toBe(2);

    const events = listEvents({ runId: run.id });
    expect(events.length).toBe(2);
    expect(events.map((e) => e.kind)).toEqual(["run_started", "step_dispatched"]);
    expect(events[1].step).toBe("First");
    expect(events[1].attemptNo).toBe(1);
  });

  it("serialises concurrent transitions via the per-run mutex", async () => {
    const run = createTestRun();

    const transitionA = applyTransition(run.id, (current) => {
      const after = {
        ...current,
        steps: {
          ...current.steps,
          A: { name: "A", status: "running" as const, attempts: 1 },
        },
      };
      return {
        runAfter: after,
        events: [{ kind: "engine_log", payload: { who: "A" } }],
        followUp: { kind: "none" },
      };
    });

    const transitionB = applyTransition(run.id, (current) => {
      const after = {
        ...current,
        steps: {
          ...current.steps,
          B: { name: "B", status: "running" as const, attempts: 1 },
        },
      };
      return {
        runAfter: after,
        events: [{ kind: "engine_log", payload: { who: "B" } }],
        followUp: { kind: "none" },
      };
    });

    await Promise.all([transitionA, transitionB]);

    const loaded = getRun(run.id);
    expect(loaded).not.toBeNull();
    // Both transitions ran, so the final snapshot should have both steps
    // AND the event log should contain both events in some order.
    expect(Object.keys(loaded!.steps).sort()).toEqual(["A", "B"]);
    expect(loaded!.eventCount).toBe(2);
    const events = listEvents({ runId: run.id });
    const whos = events.map((e) => (e.payload as { who?: string }).who).sort();
    expect(whos).toEqual(["A", "B"]);
  });

  it("rolls back when the planner throws", async () => {
    const run = createTestRun();

    await expect(
      applyTransition(run.id, () => {
        throw new Error("planner exploded");
      }),
    ).rejects.toThrow("planner exploded");

    const loaded = getRun(run.id);
    expect(loaded!.eventCount).toBe(0); // nothing committed
    expect(loaded!.currentStep).toBeNull();
  });
});

describe("listRuns / getActiveRuns / getChildRunIds", () => {
  it("filters by workspace and status", async () => {
    const a = createTestRun({ sessionId: "sa", workspaceId: "ws1" });
    const b = createTestRun({ sessionId: "sb", workspaceId: "ws2" });
    const c = createTestRun({ sessionId: "sc", workspaceId: "ws1" });

    // Mark one completed
    await applyTransition(c.id, (current) => ({
      runAfter: { ...current, status: "completed", completedAt: new Date().toISOString() },
      events: [{ kind: "run_completed" }],
      followUp: { kind: "none" },
    }));

    const ws1Runs = listRuns({ workspaceId: "ws1" });
    expect(ws1Runs.map((r) => r.id).sort()).toEqual([a.id, c.id].sort());

    const active = getActiveRuns("ws1");
    expect(active.map((r) => r.id)).toEqual([a.id]);

    // Sanity: other workspace still present
    const ws2Runs = listRuns({ workspaceId: "ws2" });
    expect(ws2Runs.map((r) => r.id)).toEqual([b.id]);
  });

  it("filters and counts runs by canonical project entity identity", () => {
    const included = createTestRun({
      sessionId: "project-included",
      workspaceId: "workspace-a",
      flowName: "Daily brief",
    });
    createTestRun({
      sessionId: "project-excluded",
      workspaceId: "workspace-b",
      flowName: "Other flow",
    });

    expect(listRuns({ projectEntityIds: ["workspace-a::Daily brief"] }).map((run) => run.id))
      .toEqual([included.id]);
    expect(countRuns({ projectEntityIds: ["workspace-a::Daily brief"] })).toBe(1);
    expect(countRuns({ projectEntityIds: [] })).toBe(0);
  });

  it("returns child run ids for a parent", () => {
    const parent = createTestRun({ sessionId: "p" });
    const child1 = createTestRun({ sessionId: "c1", parentRunId: parent.id, depth: 1 });
    const child2 = createTestRun({ sessionId: "c2", parentRunId: parent.id, depth: 1 });

    const ids = getChildRunIds(parent.id);
    expect(ids.sort()).toEqual([child1.id, child2.id].sort());
  });
});

describe("getRunTree", () => {
  it("walks parent -> children recursively", () => {
    const root = createTestRun({ sessionId: "root" });
    const mid = createTestRun({ sessionId: "mid", parentRunId: root.id, depth: 1 });
    const leaf = createTestRun({ sessionId: "leaf", parentRunId: mid.id, depth: 2 });

    const tree = getRunTree(root.id);
    const ids = tree.runs.map((r) => r.id).sort();
    expect(ids).toEqual([root.id, mid.id, leaf.id].sort());
  });
});
