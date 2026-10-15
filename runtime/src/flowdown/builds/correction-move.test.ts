/**
 * #613: a worker accepted a build, found its own artifact defective, and had
 * nowhere to put the correction. Three refusals, each correct, each pointing at
 * another: resume the compiler session (gone), dispatch a second coding worker
 * (forbidden because the first exists), retry the reserved task (done tasks
 * cannot be retried).
 *
 * The door was already open the whole time -- `job_run` with a re-sealed
 * `revise` workflow opens one fresh coding worker on the accepted build in a
 * new run of the same job. Nothing was missing but the sentence saying so. The
 * one place that said it, `findFlowdownRevisionResumeTarget`, only looks at
 * `completed` jobs, and this job was still active.
 *
 * These cover the sentence and the second half of the issue: an accepted build
 * that a later build replaced now says so on its own row, instead of being
 * distinguishable only by comparing revisions across rows.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Job } from "../../orchestration/types.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { describeFlowdownCorrectionMove } from "./correction-move.js";
import { createFlowBuild, getFlowBuild } from "./registry.js";

const WS = "ws_613";
const FLOW = "inbox-day-count";
const SOURCE = `# Flow: ${FLOW}

## Trigger

When a new email arrives.

## Steps

### Process

Process the input.
`;

let dir: string;
let flowPath: string;

function build(flowName: string, overrides: Record<string, unknown> = {}) {
  return createFlowBuild({
    workspaceId: WS,
    flowName,
    flowPath,
    artifact: { command: "node", args: ["flow.mjs"] },
    ...overrides,
  } as any);
}

/** Only the fields the guidance reads; a unit test of a reader needs no more. */
function flowdownJob(overrides: Record<string, unknown> = {}): Job {
  return {
    id: "job-613",
    runs: ["run-a", "run-b"],
    team: {
      config: {
        workflow: { kind: "flowdown-compile", workspaceId: WS, flowPath, ...overrides },
      },
    },
  } as unknown as Job;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "flowdown-correction-"));
  flowPath = join(dir, "FLOW.md");
  writeFileSync(flowPath, SOURCE);
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("#613 an accepted build that was replaced says so", () => {
  it("marks the earlier accepted build superseded by the later one", () => {
    const first = build(FLOW);
    const second = build(FLOW);

    expect(getFlowBuild(first.id)?.supersededBy).toBe(second.id);
    expect(getFlowBuild(first.id)?.supersededAt).toBeTruthy();
  });

  it("leaves the live build unsuperseded", () => {
    build(FLOW);
    const second = build(FLOW);

    expect(getFlowBuild(second.id)?.supersededBy).toBeNull();
    expect(getFlowBuild(second.id)?.supersededAt).toBeNull();
  });

  it("does not touch another flow's builds", () => {
    const other = build("unrelated-flow");
    build(FLOW);
    build(FLOW);

    expect(getFlowBuild(other.id)?.supersededBy).toBeNull();
  });

  it("keeps the first superseder rather than the most recent", () => {
    const first = build(FLOW);
    const second = build(FLOW);
    build(FLOW);

    // Superseded once is superseded; rewriting it to the newest build would
    // lose which build actually replaced this one.
    expect(getFlowBuild(first.id)?.supersededBy).toBe(second.id);
  });

  it("an older build restored after a newer one does not supersede it", () => {
    const newer = build(FLOW);
    // A backup restore can insert rows out of order. Only strictly-lower
    // revisions are marked, so replaying history cannot invert authority.
    const older = build(FLOW, { acceptedRevision: 1 });

    expect(getFlowBuild(newer.id)?.supersededBy).toBeNull();
    expect(older.acceptedRevision).toBe(1);
  });
});

describe("#613 builds accepted before the columns existed are backfilled", () => {
  it("marks historical superseded builds on the next open, and leaves the live one alone", () => {
    // A file-backed DB so the migration actually re-runs on reopen.
    const dbPath = join(dir, "orchestration.db");
    setDbPathForTests(dbPath);
    const first = build(FLOW);
    const second = build(FLOW);
    const third = build(FLOW);
    // Simulate rows written before the columns existed.
    getDb().exec("UPDATE flow_builds SET supersededAt = NULL, supersededBy = NULL");
    closeDb();

    setDbPathForTests(dbPath);

    // Each is superseded by the NEXT accepted build, not by the newest -- the
    // row records what replaced it, which is what makes it readable alone.
    expect(getFlowBuild(first.id)?.supersededBy).toBe(second.id);
    expect(getFlowBuild(second.id)?.supersededBy).toBe(third.id);
    expect(getFlowBuild(third.id)?.supersededBy).toBeNull();
    expect(getFlowBuild(first.id)?.supersededAt).toBeTruthy();
  });
});

describe("#613 the refusals name the one legal move", () => {
  it("names the accepted build, the job, the run and the revise operation", () => {
    const accepted = build(FLOW);

    const move = describeFlowdownCorrectionMove(flowdownJob());

    expect(move).toContain(accepted.id);
    expect(move).toContain("job_run");
    expect(move).toContain("revise");
    expect(move).toContain("baseBuildId");
    // The newest run, so the correction lands in this job rather than a new one.
    expect(move).toContain("run-b");
  });

  it("says nothing when the flow has no accepted build to correct", () => {
    // A refusal must not invent a move: with nothing accepted, the ordinary
    // compile path is still the right one and the refusal is simply itself.
    expect(describeFlowdownCorrectionMove(flowdownJob())).toBeNull();
  });

  it("says nothing for a job that is not a Flowdown compile", () => {
    build(FLOW);
    const job = { id: "j", runs: ["r"], team: { config: {} } } as unknown as Job;

    expect(describeFlowdownCorrectionMove(job)).toBeNull();
  });

  it("says nothing when the source cannot be read", () => {
    build(FLOW);
    rmSync(flowPath);

    // Without the source the flow cannot be named with certainty, and pointing
    // at another flow's build is worse than pointing nowhere.
    expect(describeFlowdownCorrectionMove(flowdownJob())).toBeNull();
  });
});
