// The TASKS half of the orchestration store.
//
// platform-tests/unit/task-store-atomic.test.ts already pins the property that makes
// the lost-update clobber impossible (one row per mutation). What is pinned
// here is everything around it that had no test: the read shapes and their
// ordering, the status coercion that keeps "completed" out of the column, the
// bulk write's transaction, the claim's NEGATIVE cases -- the statuses and the
// wrong job id it must refuse -- and which mutation publishes an event.

import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import type { Task } from "../../orchestration/types.js";
import { dropTempStore, makeTempStoreDir, mkTask, T0 } from "./store-test-support.js";
import {
  claimTaskConditional,
  getTask,
  insertTask,
  listTasks,
  listTasksByAgent,
  saveTasks,
  updateTaskFields,
} from "./tasks.js";

const JOB = "job-tasks";

let tmpDir: string;
let seen: DomainEvent[];
let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  tmpDir = makeTempStoreDir("jobs-store-tasks");
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  seen = [];
  unsubscribe = subscribeDomainEvents((event) => {
    seen.push(event);
  });
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  vi.restoreAllMocks();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  dropTempStore(tmpDir);
});

function types(): string[] {
  return seen.map((e) => e.type);
}

describe("task read shapes", () => {
  it("round-trips every column and reads blank optional text as undefined", async () => {
    await insertTask(
      JOB,
      mkTask("t1", JOB, {
        status: "claimed",
        assignedTo: "worker",
        dependsOn: ["t0"],
        claimedAt: "2026-08-02T00:00:00.000Z",
        completedAt: "2026-08-03T00:00:00.000Z",
        result: "",
        plan: "the plan",
        planApprovedBy: "coord",
        sessionKey: "agent:w:1",
        workspaceIndexes: [0, 2],
        artifacts: [
          { id: "a1", kind: "text", title: "t", content: "c", createdAt: T0, createdBy: "w" },
        ],
        recoveryAttempts: 2,
      }),
    );

    const task = await getTask("t1", JOB);
    expect(task).toMatchObject({
      id: "t1",
      jobId: JOB,
      runId: "run-1",
      status: "claimed",
      assignedTo: "worker",
      dependsOn: ["t0"],
      claimedAt: "2026-08-02T00:00:00.000Z",
      completedAt: "2026-08-03T00:00:00.000Z",
      plan: "the plan",
      planApprovedBy: "coord",
      sessionKey: "agent:w:1",
      workspaceIndexes: [0, 2],
      recoveryAttempts: 2,
    });
    expect(task!.result).toBeUndefined();
    expect(task!.artifacts).toHaveLength(1);
  });

  it("lists a job's tasks oldest first", async () => {
    await insertTask(JOB, mkTask("b", JOB, { createdAt: "2026-08-02T00:00:00.000Z" }));
    await insertTask(JOB, mkTask("a", JOB, { createdAt: "2026-08-01T00:00:00.000Z" }));
    await insertTask(JOB, mkTask("c", JOB, { createdAt: "2026-08-03T00:00:00.000Z" }));

    expect((await listTasks(JOB)).map((t) => t.id)).toEqual(["a", "b", "c"]);
  });

  it("scopes getTask by job, so a task id from another job reads as absent", async () => {
    await insertTask(JOB, mkTask("t1", JOB));
    expect(await getTask("t1", "another-job")).toBeNull();
    expect(await getTask("nope", JOB)).toBeNull();
  });

  it("defaults recoveryAttempts to 0 when the column is not a number", async () => {
    // The column is NOT NULL, but SQLite's affinity leaves a non-numeric
    // string as TEXT, which is exactly what a bad writer would leave behind.
    await insertTask(JOB, mkTask("t1", JOB));
    getOrchestrationDb()
      .prepare("UPDATE tasks SET recoveryAttempts = 'many' WHERE id = 't1'")
      .run();
    expect((await getTask("t1", JOB))!.recoveryAttempts).toBe(0);
  });
});

describe("listTasksByAgent", () => {
  beforeEach(async () => {
    for (const [id, day] of [
      ["t1", "01"],
      ["t2", "02"],
      ["t3", "03"],
    ] as const) {
      await insertTask(
        JOB,
        mkTask(id, JOB, { assignedTo: "worker-a", createdAt: `2026-08-${day}T00:00:00.000Z` }),
      );
    }
    await insertTask(JOB, mkTask("t4", JOB, { assignedTo: "worker-b" }));
  });

  it("returns that agent's tasks newest first, with the unpaged total", async () => {
    const result = await listTasksByAgent({ agentId: "worker-a" });
    expect(result.tasks.map((t) => t.id)).toEqual(["t3", "t2", "t1"]);
    expect(result).toMatchObject({ total: 3, offset: 0, limit: 20 });
  });

  it("pages while the total stays the whole match", async () => {
    const result = await listTasksByAgent({ agentId: "worker-a", offset: 1, limit: 1 });
    expect(result.tasks.map((t) => t.id)).toEqual(["t2"]);
    expect(result).toMatchObject({ total: 3, offset: 1, limit: 1 });
  });

  it("answers empty for an agent with nothing assigned", async () => {
    expect(await listTasksByAgent({ agentId: "nobody" })).toEqual({
      tasks: [],
      total: 0,
      offset: 0,
      limit: 20,
    });
  });
});

describe("task status coercion", () => {
  it("maps the LLM's favourite wrong word to done, on every write path", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await insertTask(JOB, mkTask("t1", JOB, { status: "completed" as Task["status"] }));
    expect((await getTask("t1", JOB))!.status).toBe("done");

    await saveTasks(JOB, [mkTask("t2", JOB, { status: "completed" as Task["status"] })]);
    expect((await getTask("t2", JOB))!.status).toBe("done");

    const patched = await updateTaskFields(JOB, "t2", { status: "completed" as Task["status"] });
    expect(patched!.status).toBe("done");
    expect(warn).toHaveBeenCalled();
  });

  it("parks anything else unknown at pending rather than dropping the row", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await insertTask(JOB, mkTask("t1", JOB, { status: "in_progress" as Task["status"] }));

    expect((await getTask("t1", JOB))!.status).toBe("pending");
    expect(error).toHaveBeenCalled();
  });

  it("leaves every valid status alone", async () => {
    const valid: Task["status"][] = [
      "pending",
      "approved",
      "claimed",
      "planning",
      "done",
      "failed",
      "dropped",
      "cancelled",
    ];
    for (const status of valid) {
      await insertTask(JOB, mkTask(`t-${status}`, JOB, { status }));
      expect((await getTask(`t-${status}`, JOB))!.status).toBe(status);
    }
  });

  it("writes the coerced status back onto the caller's task object in a bulk save", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const task = mkTask("t1", JOB, { status: "completed" as Task["status"] });
    await saveTasks(JOB, [task]);
    expect(task.status).toBe("done");
  });
});

describe("saveTasks -- the bulk write", () => {
  it("replaces the job's whole task set and publishes once", async () => {
    await saveTasks(JOB, [mkTask("t1", JOB), mkTask("t2", JOB)]);
    seen.length = 0;

    await saveTasks(JOB, [mkTask("t3", JOB)]);

    expect((await listTasks(JOB)).map((t) => t.id)).toEqual(["t3"]);
    expect(types()).toEqual(["tasks.updated"]);
  });

  it("leaves another job's tasks alone", async () => {
    await insertTask("other", mkTask("o1", "other"));
    await saveTasks(JOB, [mkTask("t1", JOB)]);

    expect((await listTasks("other")).map((t) => t.id)).toEqual(["o1"]);
  });

  it("takes the job id from the argument when the task carries none", async () => {
    await saveTasks(JOB, [mkTask("t1", JOB, { jobId: "" })]);
    expect((await listTasks(JOB)).map((t) => t.id)).toEqual(["t1"]);
  });

  it("rolls back the whole set when one row cannot be written", async () => {
    await saveTasks(JOB, [mkTask("keep", JOB)]);
    seen.length = 0;

    // A duplicate primary key inside the batch: the second insert throws.
    await expect(saveTasks(JOB, [mkTask("dup", JOB), mkTask("dup", JOB)])).rejects.toThrow();

    expect((await listTasks(JOB)).map((t) => t.id)).toEqual(["keep"]);
    expect(types()).toEqual([]);
  });

  it("writes an empty set as an empty set", async () => {
    await saveTasks(JOB, [mkTask("t1", JOB)]);
    await saveTasks(JOB, []);
    expect(await listTasks(JOB)).toEqual([]);
  });
});

describe("updateTaskFields", () => {
  beforeEach(async () => {
    await insertTask(JOB, mkTask("t1", JOB));
    seen.length = 0;
  });

  it("ignores keys that are not patchable columns", async () => {
    const patched = await updateTaskFields(JOB, "t1", {
      title: "renamed",
      id: "hijacked",
      jobId: "hijacked",
      createdAt: "1999-01-01T00:00:00.000Z",
      createdBy: "hijacked",
    } as Partial<Task>);

    expect(patched).toMatchObject({
      id: "t1",
      jobId: JOB,
      title: "renamed",
      createdAt: T0,
      createdBy: "coord",
    });
  });

  it("serialises the JSON columns and defaults a cleared one to []", async () => {
    const patched = await updateTaskFields(JOB, "t1", {
      dependsOn: ["a", "b"],
      workspaceIndexes: undefined,
    });
    expect(patched!.dependsOn).toEqual(["a", "b"]);
    expect(patched!.workspaceIndexes).toEqual([]);
  });

  it("coerces a non-numeric recoveryAttempts to 0", async () => {
    const patched = await updateTaskFields(JOB, "t1", {
      recoveryAttempts: "3" as unknown as number,
    });
    expect(patched!.recoveryAttempts).toBe(0);
  });

  it("reads the row back without writing, and without publishing, for an empty patch", async () => {
    const patched = await updateTaskFields(JOB, "t1", {});
    expect(patched!.id).toBe("t1");
    expect(types()).toEqual([]);
  });

  it("publishes nothing when the patch matches no row", async () => {
    expect(await updateTaskFields(JOB, "nope", { title: "x" })).toBeNull();
    expect(await updateTaskFields("other-job", "t1", { title: "x" })).toBeNull();
    expect(types()).toEqual([]);
  });

  it("publishes tasks.updated once for a patch that lands", async () => {
    await updateTaskFields(JOB, "t1", { title: "renamed" });
    expect(types()).toEqual(["tasks.updated"]);
  });
});

describe("claimTaskConditional -- the negatives", () => {
  const claim = {
    assignedTo: "worker",
    sessionKey: "agent:w:1",
    claimedAt: "2026-08-05T00:00:00.000Z",
  };

  it.each(["claimed", "planning", "done", "failed", "dropped", "cancelled"] as const)(
    "refuses a task already in status %s, and leaves it untouched",
    async (status) => {
      await insertTask(JOB, mkTask("t1", JOB, { status, assignedTo: "someone-else" }));
      seen.length = 0;

      expect(await claimTaskConditional(JOB, "t1", claim)).toBe(false);

      const task = await getTask("t1", JOB);
      expect(task!.status).toBe(status);
      expect(task!.assignedTo).toBe("someone-else");
      expect(types()).toEqual([]);
    },
  );

  it("refuses a task id from another job", async () => {
    await insertTask(JOB, mkTask("t1", JOB));
    expect(await claimTaskConditional("another-job", "t1", claim)).toBe(false);
    expect((await getTask("t1", JOB))!.status).toBe("pending");
  });

  it("refuses a task that does not exist", async () => {
    expect(await claimTaskConditional(JOB, "nope", claim)).toBe(false);
    expect(types()).toEqual([]);
  });

  it("wins on pending and on approved, publishing once, and writes all three fields", async () => {
    await insertTask(JOB, mkTask("t1", JOB, { status: "pending" }));
    await insertTask(JOB, mkTask("t2", JOB, { status: "approved" }));
    seen.length = 0;

    expect(await claimTaskConditional(JOB, "t1", claim)).toBe(true);
    expect(await claimTaskConditional(JOB, "t2", claim)).toBe(true);

    expect(await getTask("t1", JOB)).toMatchObject({
      status: "claimed",
      assignedTo: "worker",
      sessionKey: "agent:w:1",
      claimedAt: "2026-08-05T00:00:00.000Z",
    });
    expect(types()).toEqual(["tasks.updated", "tasks.updated"]);
  });

  it("accepts a claim with no session key, storing it as absent", async () => {
    await insertTask(JOB, mkTask("t1", JOB));
    expect(await claimTaskConditional(JOB, "t1", { assignedTo: "worker", claimedAt: T0 })).toBe(
      true,
    );
    expect((await getTask("t1", JOB))!.sessionKey).toBeUndefined();
  });
});

describe("insertTask", () => {
  it("takes the job id from the argument when the task carries none, and publishes", async () => {
    await insertTask(JOB, mkTask("t1", JOB, { jobId: "" }));
    expect((await getTask("t1", JOB))!.jobId).toBe(JOB);
    expect(types()).toEqual(["tasks.updated"]);
  });

  it("refuses a duplicate id rather than overwriting the row", async () => {
    await insertTask(JOB, mkTask("t1", JOB, { title: "first" }));
    await expect(insertTask(JOB, mkTask("t1", JOB, { title: "second" }))).rejects.toThrow();
    expect((await getTask("t1", JOB))!.title).toBe("first");
  });
});
