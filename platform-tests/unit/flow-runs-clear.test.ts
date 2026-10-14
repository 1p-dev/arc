import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { createRun, clearRuns, listRuns, listEvents, CLEAR_RUNS_UNSCOPED_MESSAGE } from "../../runtime/src/flowdown/store/runs.js";

// #81: clearRuns deletes TERMINAL flow runs (+ their events/waits) only, never
// non-terminal ones. Single source of truth behind flow.runs.clear + flow_runs_clear.

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-runs-clear-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});
afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

let seq = 0;
function makeRun(opts: { status: string; workspaceId?: string; flowName?: string; completedAt?: string }): string {
  const run = createRun({
    flowName: opts.flowName ?? "demo",
    flowPath: "flows/demo/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" } as any,
    agentId: "main",
    sessionId: `s-${seq++}`,
    workspaceId: opts.workspaceId ?? "main",
    projectId: DEFAULT_PROJECT_ID,
  });
  // createRun starts as "running"; force the desired status/timestamps directly.
  getDb()
    .prepare("UPDATE flow_runs SET status = ?, completedAt = ? WHERE id = ?")
    .run(opts.status, opts.completedAt ?? null, run.id);
  return run.id;
}
function addEvent(runId: string): void {
  getDb()
    .prepare("INSERT INTO flow_events (id, runId, ts, kind, payload) VALUES (?, ?, ?, ?, '{}')")
    .run(`e-${seq++}`, runId, Date.now(), "step.started");
}
function addWait(runId: string): void {
  getDb()
    .prepare("INSERT INTO flow_run_waits (waitId, runId, invocationId, matcher, status, createdAt) VALUES (?, ?, ?, '{}', 'open', ?)")
    .run(`w-${seq++}`, runId, `inv-${seq++}`, new Date().toISOString());
}
const ids = () => listRuns({ limit: 500 }).map((r) => r.id).sort();

describe("clearRuns (#81)", () => {
  it("deletes terminal runs + their events/waits, keeps non-terminal", () => {
    const done = makeRun({ status: "completed" });
    addEvent(done); addEvent(done); addWait(done);
    const running = makeRun({ status: "running" });
    addEvent(running);

    const res = clearRuns({ workspaceId: "main" });

    expect(res.deleted).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.eventsDeleted).toBe(2);
    expect(res.waitsDeleted).toBe(1);
    expect(ids()).toEqual([running]); // running survives
    expect(listEvents({ runId: done })).toHaveLength(0); // events gone
    expect(listEvents({ runId: running })).toHaveLength(1); // running's events kept
  });

  it("never deletes any non-terminal status", () => {
    makeRun({ status: "running" });
    makeRun({ status: "suspended" });
    makeRun({ status: "awaiting_child" });
    const res = clearRuns({ workspaceId: "main" });
    expect(res.deleted).toBe(0);
    expect(res.skipped).toBe(3);
    expect(ids()).toHaveLength(3);
  });

  it("filters by status (terminal only) and by flowName", () => {
    makeRun({ status: "failed", flowName: "a" });
    makeRun({ status: "completed", flowName: "a" });
    makeRun({ status: "failed", flowName: "b" });

    const res = clearRuns({ workspaceId: "main", flowName: "a", status: "failed" });
    expect(res.deleted).toBe(1);
    expect(listRuns({ limit: 500 }).map((r) => `${r.flowName}:${r.status}`).sort())
      .toEqual(["a:completed", "b:failed"]);
  });

  it("requesting only a non-terminal status deletes nothing", () => {
    makeRun({ status: "completed" });
    const res = clearRuns({ workspaceId: "main", status: "running" as any });
    expect(res.deleted).toBe(0);
  });

  it("olderThanMs only clears runs past the cutoff", () => {
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString();
    const recent = new Date().toISOString();
    makeRun({ status: "completed", completedAt: old });
    const keep = makeRun({ status: "completed", completedAt: recent });

    const res = clearRuns({ workspaceId: "main", olderThanMs: 7 * 24 * 3600 * 1000 });
    expect(res.deleted).toBe(1);
    expect(ids()).toEqual([keep]);
  });

  it("scopes to workspaceId", () => {
    makeRun({ status: "completed", workspaceId: "main" });
    const other = makeRun({ status: "completed", workspaceId: "other" });
    const res = clearRuns({ workspaceId: "main" });
    expect(res.deleted).toBe(1);
    expect(ids()).toEqual([other]);
  });

  // #548: an unscoped clear used to be the silent default and deleted every
  // terminal run on mai. Now "everything" is only what happens when it is asked
  // for in so many words.
  it("refuses an unscoped clear and deletes nothing (#548)", () => {
    const a = makeRun({ status: "completed", workspaceId: "main" });
    const b = makeRun({ status: "failed", workspaceId: "other" });
    expect(() => clearRuns({})).toThrow(CLEAR_RUNS_UNSCOPED_MESSAGE);
    expect(() => clearRuns()).toThrow(/no scope given/);
    expect(() => clearRuns({ all: false })).toThrow(/all: true/);
    expect(ids()).toEqual([a, b].sort());
  });

  it("clears every terminal run across workspaces only with an explicit all: true, keeping live runs (#548)", () => {
    makeRun({ status: "completed", workspaceId: "main" });
    makeRun({ status: "failed", workspaceId: "other" });
    const live = makeRun({ status: "running", workspaceId: "other" });
    const res = clearRuns({ all: true });
    expect(res.deleted).toBe(2);
    expect(res.skipped).toBe(1);
    expect(ids()).toEqual([live]);
  });

  it("treats a status filter alone as a scope (#548)", () => {
    makeRun({ status: "failed" });
    const keep = makeRun({ status: "completed" });
    const res = clearRuns({ status: "failed" });
    expect(res.deleted).toBe(1);
    expect(ids()).toEqual([keep]);
  });
});
