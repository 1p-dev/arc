/**
 * The cross-lane task guard (chunk 19 pin, written before the module moves).
 *
 * A run has one coordinator and at most one linked worker per task. The guard
 * is what stopped "two coordinators reaching into one run" (job c2a0c2e6:
 * coord-B from run #2 dropped run #1's tasks as superseded). It is a security
 * boundary with no direct test of its own, so these pins hold every branch,
 * including the three deliberate fall-open cases and the asymmetry between the
 * task-level and run-level checks -- a worker may finish its own task but may
 * not add tasks to the board.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { saveJob } from "../store/jobs.js";
import { saveRuns } from "../store/runs.js";
import type { Job, Run, Task } from "../../orchestration/types.js";

import { authoriseRunMutation, authoriseTaskMutation, refusedContent } from "./task-authorise.js";
import {
  dropTempStore,
  makeTempStoreDir,
  mkJob,
  mkRun,
  mkTask,
} from "../store/store-test-support.js";

const JOB = "job-lane-guard";
const COORD = "agent:coord:job-lane-guard:run-1";
const WORKER = "agent:worker:job-lane-guard:task-1";
const INTRUDER = "agent:coord-b:job-lane-guard:run-2";

let dir: string | undefined;

beforeEach(async () => {
  dir = makeTempStoreDir("lane-guard");
  setDbPathForTests(`${dir}/orchestration.db`);
  const job: Job = mkJob(JOB, { runs: ["run-1"] });
  await saveJob(job);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  dropTempStore(dir);
  dir = undefined;
});

async function seedRun(over: Partial<Run> = {}): Promise<void> {
  await saveRuns(JOB, [mkRun("run-1", JOB, { coordinatorSessionKey: COORD, ...over })]);
}

function task(over: Partial<Task> = {}): Task {
  return mkTask("task-1", JOB, { runId: "run-1", ...over });
}

describe("authoriseTaskMutation", () => {
  it("falls open when the caller's session is unknown (gateway-internal callers)", async () => {
    await seedRun();
    // Deliberately does not even read the run: an unknown caller is trusted.
    await expect(authoriseTaskMutation(task(), undefined)).resolves.toEqual({ ok: true });
  });

  it("falls open when the run records no coordinator (legacy row)", async () => {
    await seedRun({ coordinatorSessionKey: undefined });
    const result = await authoriseTaskMutation(task(), INTRUDER);
    expect(result.ok).toBe(true);
    expect(result.run?.id).toBe("run-1");
  });

  it("falls open when the task's run is not on the job at all", async () => {
    await seedRun();
    const result = await authoriseTaskMutation(task({ runId: "run-missing" }), INTRUDER);
    expect(result).toEqual({ ok: true, run: undefined });
  });

  it("authorises the run's own coordinator", async () => {
    await seedRun();
    const result = await authoriseTaskMutation(task(), COORD);
    expect(result.ok).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("authorises the task's linked worker", async () => {
    await seedRun();
    const result = await authoriseTaskMutation(task({ sessionKey: WORKER }), WORKER);
    expect(result.ok).toBe(true);
  });

  it("refuses another run's coordinator, and names both lanes", async () => {
    await seedRun();
    const result = await authoriseTaskMutation(task({ sessionKey: WORKER }), INTRUDER);
    expect(result.ok).toBe(false);
    expect(result.run?.id).toBe("run-1");
    expect(result.reason).toContain("Cross-lane task mutation refused");
    expect(result.reason).toContain(INTRUDER);
    expect(result.reason).toContain(COORD);
    expect(result.reason).toContain(WORKER);
  });

  it("says so plainly when the task has no linked worker", async () => {
    await seedRun();
    const result = await authoriseTaskMutation(task(), INTRUDER);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('"(none)"');
  });

  it("refuses a worker linked to a DIFFERENT task in the same run", async () => {
    await seedRun();
    const other = "agent:worker:job-lane-guard:task-2";
    const result = await authoriseTaskMutation(task({ sessionKey: WORKER }), other);
    expect(result.ok).toBe(false);
  });
});

describe("authoriseRunMutation", () => {
  it("falls open on an unknown caller", async () => {
    await seedRun();
    await expect(authoriseRunMutation(JOB, "run-1", undefined)).resolves.toEqual({ ok: true });
  });

  it("refuses a run that does not exist, by name", async () => {
    await seedRun();
    const result = await authoriseRunMutation(JOB, "run-missing", COORD);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Run run-missing not found on job job-lane-guard.");
    expect(result.run).toBeUndefined();
  });

  it("falls open on a run with no coordinator recorded", async () => {
    await seedRun({ coordinatorSessionKey: undefined });
    const result = await authoriseRunMutation(JOB, "run-1", INTRUDER);
    expect(result.ok).toBe(true);
  });

  it("authorises the run's coordinator", async () => {
    await seedRun();
    await expect(authoriseRunMutation(JOB, "run-1", COORD)).resolves.toMatchObject({ ok: true });
  });

  it("refuses a WORKER: the board belongs to the coordinator alone", async () => {
    await seedRun();
    const result = await authoriseRunMutation(JOB, "run-1", WORKER);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("Cross-lane run mutation refused");
    expect(result.reason).toContain("is not this run's coordinator");
  });
});

describe("refusedContent", () => {
  it("carries the machine-readable code and the guard's own sentence", () => {
    const payload = refusedContent({ ok: false, reason: "because" });
    expect(payload.content).toHaveLength(1);
    expect(payload.content[0]?.type).toBe("text");
    expect(JSON.parse(payload.content[0]!.text)).toEqual({
      error: "not_authorised",
      message: "because",
    });
  });
});
