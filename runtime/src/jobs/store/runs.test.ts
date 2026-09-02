// The RUNS half of the orchestration store.
//
// A job's runs are ordered by an explicit `order` column rather than by time,
// and the job row carries a denormalised copy of the run ids that only the
// narrow appendJobRunId/deleteRun operations may touch. Both facts are load
// bearing and neither had a test.

import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import { getJob, saveJob } from "./jobs.js";
import { appendJobRunId, insertRun, listRuns, saveRuns, updateRun } from "./runs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, T0 } from "./store-test-support.js";

const JOB = "job-runs";

let tmpDir: string;
let seen: DomainEvent[];
let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  tmpDir = makeTempStoreDir("jobs-store-runs");
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  seen = [];
  unsubscribe = subscribeDomainEvents((event) => {
    seen.push(event);
  });
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  dropTempStore(tmpDir);
});

function types(): string[] {
  return seen.map((e) => e.type);
}

describe("run read shapes", () => {
  it("round-trips every column and reads blank optional text as undefined", async () => {
    await insertRun(
      mkRun("r1", JOB, {
        instruction: "do it",
        status: "done",
        tasks: ["t1", "t2"],
        dependsOn: ["r0"],
        plan: "the plan",
        summary: "",
        order: 3,
        coordinatorSessionKey: "agent:c:1",
      }),
    );

    const [run] = await listRuns(JOB);
    expect(run).toMatchObject({
      id: "r1",
      jobId: JOB,
      instruction: "do it",
      createdAt: T0,
      status: "done",
      tasks: ["t1", "t2"],
      dependsOn: ["r0"],
      plan: "the plan",
      order: 3,
      coordinatorSessionKey: "agent:c:1",
    });
    expect(run.summary).toBeUndefined();
  });

  it("orders by the explicit order column, then createdAt, not by insertion", async () => {
    await insertRun(mkRun("third", JOB, { order: 2, createdAt: "2026-08-01T00:00:00.000Z" }));
    await insertRun(mkRun("first", JOB, { order: 1, createdAt: "2026-08-02T00:00:00.000Z" }));
    await insertRun(mkRun("second", JOB, { order: 1, createdAt: "2026-08-03T00:00:00.000Z" }));

    expect((await listRuns(JOB)).map((r) => r.id)).toEqual(["first", "second", "third"]);
  });

  it("parses a stringified order, and falls back to 0 when it is not a number", async () => {
    await insertRun(mkRun("r1", JOB));
    await insertRun(mkRun("r2", JOB));
    const db = getOrchestrationDb();
    db.prepare(`UPDATE runs SET "order" = '7' WHERE id = 'r1'`).run();
    db.prepare(`UPDATE runs SET "order" = 'not a number' WHERE id = 'r2'`).run();

    const byId = new Map((await listRuns(JOB)).map((r) => [r.id, r.order]));
    expect(byId.get("r1")).toBe(7);
    expect(byId.get("r2")).toBe(0);
  });

  it("scopes to one job", async () => {
    await insertRun(mkRun("r1", JOB));
    await insertRun(mkRun("r2", "other"));
    expect((await listRuns(JOB)).map((r) => r.id)).toEqual(["r1"]);
  });
});

describe("insertRun", () => {
  it("publishes runs.updated for the run's own job", async () => {
    await insertRun(mkRun("r1", JOB));
    expect(types()).toEqual(["runs.updated"]);
    expect(seen[0].entityId).toBe(JOB);
  });

  it("refuses a duplicate id rather than overwriting the row", async () => {
    await insertRun(mkRun("r1", JOB, { instruction: "first" }));
    await expect(insertRun(mkRun("r1", JOB, { instruction: "second" }))).rejects.toThrow();
    expect((await listRuns(JOB))[0].instruction).toBe("first");
  });
});

describe("saveRuns -- the bulk write", () => {
  it("replaces the job's whole run set and publishes once", async () => {
    await insertRun(mkRun("r1", JOB));
    seen.length = 0;

    await saveRuns(JOB, [mkRun("r2", JOB)]);

    expect((await listRuns(JOB)).map((r) => r.id)).toEqual(["r2"]);
    expect(types()).toEqual(["runs.updated"]);
  });

  it("takes the job id from the argument when the run carries none", async () => {
    await saveRuns(JOB, [mkRun("r1", JOB, { jobId: "" })]);
    expect((await listRuns(JOB)).map((r) => r.id)).toEqual(["r1"]);
  });

  it("rolls back the whole batch when one row cannot be written", async () => {
    await saveRuns(JOB, [mkRun("keep", JOB)]);
    seen.length = 0;

    await expect(saveRuns(JOB, [mkRun("dup", JOB), mkRun("dup", JOB)])).rejects.toThrow();

    expect((await listRuns(JOB)).map((r) => r.id)).toEqual(["keep"]);
    expect(types()).toEqual([]);
  });
});

describe("updateRun", () => {
  beforeEach(async () => {
    await insertRun(
      mkRun("r1", JOB, { status: "active", summary: "before", plan: "p", tasks: ["t1"] }),
    );
    seen.length = 0;
  });

  it("writes only the named fields and leaves the rest", async () => {
    await updateRun("r1", { status: "done" });

    const [run] = await listRuns(JOB);
    expect(run).toMatchObject({ status: "done", summary: "before", plan: "p", tasks: ["t1"] });
  });

  it("writes every field it accepts", async () => {
    await updateRun("r1", {
      status: "failed",
      summary: "after",
      coordinatorSessionKey: "agent:c:2",
      plan: "p2",
      tasks: ["t1", "t2"],
    });

    expect((await listRuns(JOB))[0]).toMatchObject({
      status: "failed",
      summary: "after",
      coordinatorSessionKey: "agent:c:2",
      plan: "p2",
      tasks: ["t1", "t2"],
    });
  });

  it("publishes runs.updated for the job that owns the run", async () => {
    await updateRun("r1", { status: "done" });
    expect(types()).toEqual(["runs.updated"]);
    expect(seen[0].entityId).toBe(JOB);
  });

  it("does nothing, event included, for an empty patch", async () => {
    await updateRun("r1", {});
    expect((await listRuns(JOB))[0].status).toBe("active");
    expect(types()).toEqual([]);
  });

  it("publishes nothing for a run that does not exist", async () => {
    await updateRun("nope", { status: "done" });
    expect(types()).toEqual([]);
  });
});

describe("appendJobRunId", () => {
  beforeEach(async () => {
    await saveJob(mkJob(JOB, { runs: ["r1"] }));
    seen.length = 0;
  });

  it("appends a new run id, bumps updatedAt and publishes", async () => {
    await appendJobRunId(JOB, "r2");

    const job = await getJob(JOB);
    expect(job!.runs).toEqual(["r1", "r2"]);
    expect(job!.updatedAt).not.toBe(T0);
    expect(types()).toEqual(["job.updated"]);
  });

  it("is idempotent: an id already present is neither duplicated nor published", async () => {
    await appendJobRunId(JOB, "r1");

    const job = await getJob(JOB);
    expect(job!.runs).toEqual(["r1"]);
    expect(job!.updatedAt).toBe(T0);
    expect(types()).toEqual([]);
  });

  it("keeps insertion order across several appends", async () => {
    await appendJobRunId(JOB, "r2");
    await appendJobRunId(JOB, "r3");
    expect((await getJob(JOB))!.runs).toEqual(["r1", "r2", "r3"]);
  });
});
