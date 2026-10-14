// listRuns' active-order mode: live runs (running/suspended/awaiting_child)
// first, then startedAt DESC. Backs the Automations Hub flows source so a
// long-running run is never paged below freshly-started terminal runs.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { createRun, listRuns } from "../../runtime/src/flowdown/store/runs.js";
// The run status is flowdown's own type; the orchestration seam does not
// re-export it, and the registry this suite drives reads it from there.
import type { FlowRunStatus } from "../../runtime/src/flowdown/lib/types.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "player-one-flow-active-order-"));
  setDbPathForTests(join(dir, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("listRuns active-order", () => {
  beforeEach(() => {
    // startedAt minute → status. Two live (running/suspended) and three
    // terminal, deliberately interleaved in time so ordering can't pass by
    // accident of insertion order.
    seed("r-run-late", 3, "running");
    seed("r-done-newest", 5, "completed");
    seed("r-susp-old", 2, "suspended");
    seed("r-fail-mid", 4, "failed");
    seed("r-run-oldest", 1, "running");
  });

  it("orders live runs first, then startedAt DESC", () => {
    const ids = listRuns({ order: "active-order", limit: 100 }).map((r) => r.id);
    expect(ids).toEqual([
      // live group, startedAt DESC
      "r-run-late", "r-susp-old", "r-run-oldest",
      // terminal group, startedAt DESC
      "r-done-newest", "r-fail-mid",
    ]);
  });

  it("default order stays startedAt DESC (no behaviour change for existing callers)", () => {
    const ids = listRuns({ limit: 100 }).map((r) => r.id);
    expect(ids).toEqual([
      "r-done-newest", "r-fail-mid", "r-run-late", "r-susp-old", "r-run-oldest",
    ]);
  });

  it("pages stably under active-order", () => {
    const page = (offset: number) =>
      listRuns({ order: "active-order", limit: 2, offset }).map((r) => r.id);
    expect(page(0)).toEqual(["r-run-late", "r-susp-old"]);
    expect(page(2)).toEqual(["r-run-oldest", "r-done-newest"]);
    expect(page(4)).toEqual(["r-fail-mid"]);
  });
});

// Seed a run, then force its status + startedAt (createRun always starts
// "running" at now). sessionId must be unique (idx_flow_runs_session).
function seed(id: string, startMinute: number, status: FlowRunStatus): void {
  const run = createRun({
    flowName: id,
    flowPath: `flows/${id}/FLOW.md`,
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "agent-test",
    sessionId: `session-${id}`,
    workspaceId: "ws-test",
    projectId: DEFAULT_PROJECT_ID,
  });
  const startedAt = new Date(Date.UTC(2026, 0, 1, 0, startMinute, 0)).toISOString();
  getDb()
    .prepare("UPDATE flow_runs SET id = ?, status = ?, startedAt = ? WHERE id = ?")
    .run(id, status, startedAt, run.id);
}
