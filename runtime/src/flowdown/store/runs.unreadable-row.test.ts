/**
 * One corrupt stored row must cost that row, not the page.
 *
 * The int-9 probe of 0.3.211 on mai (abnormality 4) found `flow_runs_list`
 * answering `list_failed: Unterminated string in JSON at position 4497 (line 1
 * column 4498)` for every page of 400 rows or more. `offset=200 limit=50`
 * reproduced it and `offset=250 limit=50` was clean, so exactly ONE stored run
 * in the 200-250 band carried a truncated payload -- and because `listRuns`
 * mapped `rowToRun` over the whole page, that single row threw and took all 400
 * readable runs with it. On that box no page of 400 could ever be served, and
 * the default page of 50 only worked because the bad row sat deep.
 *
 * These pin the repair: the readable rows are served, the unreadable one is
 * skipped and counted, and the caller is told how many rows it is missing.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";

// The warn line is the only way an operator finds the bad row on the box, so it
// is pinned rather than left to the file log. Everything else in the module
// stays real.
const logWarn = vi.fn();
vi.mock("../../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logger.js")>()),
  logWarn,
}));

const { createRun, listRuns } = await import("./runs.js");
type UnreadableRun = import("./runs.js").UnreadableRun;

let dir: string;

beforeEach(() => {
  logWarn.mockClear();
  dir = mkdtempSync(join(realpathSync(tmpdir()), "player-one-flow-unreadable-row-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

/** Seed a run under a known id, so the corrupt one can be named in an assertion. */
function seed(id: string): void {
  const run = createRun({
    flowName: id,
    flowPath: `flows/${id}/FLOW.md`,
    inputs: { seeded: id },
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "agent-test",
    sessionId: `session-${id}`,
    workspaceId: "ws-test",
    projectId: DEFAULT_PROJECT_ID,
  });
  getOrchestrationDb().prepare("UPDATE flow_runs SET id = ? WHERE id = ?").run(id, run.id);
}

/**
 * Truncate one row's stored JSON exactly as mai's row is truncated: a string
 * that opens and never closes, so `JSON.parse` throws "Unterminated string".
 */
function corrupt(id: string): void {
  getOrchestrationDb().prepare("UPDATE flow_runs SET inputs = ? WHERE id = ?").run('{"payload":"a truncated str', id);
}

describe("listRuns with an unreadable row", () => {
  beforeEach(() => {
    seed("run-good-1");
    seed("run-bad");
    seed("run-good-2");
    corrupt("run-bad");
  });

  it("serves the readable rows instead of losing the page", () => {
    const runs = listRuns({ limit: 100 });

    expect(runs.map((r) => r.id).toSorted()).toEqual(["run-good-1", "run-good-2"]);
  });

  it("reports the skipped row to a caller that asks, naming it", () => {
    const skipped: UnreadableRun[] = [];

    listRuns({ limit: 100, onUnreadableRun: (row) => skipped.push(row) });

    expect(skipped).toHaveLength(1);
    expect(skipped[0].runId).toBe("run-bad");
    expect(skipped[0].error).toContain("JSON");
  });

  it("warns once, naming the run, so the bad row can be found on the box", () => {
    listRuns({ limit: 100 });

    expect(logWarn).toHaveBeenCalledTimes(1);
    const line = String(logWarn.mock.calls[0][0]);
    expect(line).toContain("run-bad");
    expect(line).toContain("skipped unreadable run");
    // The `subsystem:` prefix is what routes it to the warn census on a box.
    expect(line.startsWith("flow-runs: ")).toBe(true);
  });

  it("reports nothing when every row reads", () => {
    const skipped: UnreadableRun[] = [];

    const runs = listRuns({ flowName: "run-good-1", limit: 100, onUnreadableRun: (row) => skipped.push(row) });

    expect(runs).toHaveLength(1);
    expect(skipped).toEqual([]);
  });

  it("still serves a page whose only row is unreadable, as an empty page", () => {
    const skipped: UnreadableRun[] = [];

    const runs = listRuns({ flowName: "run-bad", limit: 100, onUnreadableRun: (row) => skipped.push(row) });

    expect(runs).toEqual([]);
    expect(skipped.map((row) => row.runId)).toEqual(["run-bad"]);
  });
});
