// The TASK SESSION TIMELINE.
//
// task_sessions is the append-only record of every session that ever touched a
// task, and it backs the Team tab, the silent-exit reminder and logs_query's
// back-trace. Two things in it are scar tissue and are pinned as such: the
// agent id derived from the session key shape, and the coercion of optional
// fields to null (node:sqlite refuses to bind `undefined`, which broke every
// claim until it was fixed).

import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { saveJob } from "./jobs.js";
import { insertRun } from "./runs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, mkTask } from "./store-test-support.js";
import {
  findClaimedTasksForSession,
  listJobSessions,
  listTaskSessions,
  recordTaskSession,
} from "./task-sessions.js";
import { insertTask } from "./tasks.js";

const JOB = "job-sessions";

let tmpDir: string;

beforeEach(() => {
  tmpDir = makeTempStoreDir("jobs-store-task-sessions");
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  dropTempStore(tmpDir);
});

function rawSessions(): Array<Record<string, unknown>> {
  return getOrchestrationDb()
    .prepare("SELECT * FROM task_sessions ORDER BY rowid ASC")
    .all() as Array<Record<string, unknown>>;
}

function seedSession(over: Record<string, unknown>): void {
  const row = {
    id: "s1",
    jobId: JOB,
    taskId: "t1",
    sessionKey: "agent:w:1",
    agentId: "w",
    role: "claim",
    recordedAt: "2026-08-01T00:00:00.000Z",
    message: null,
    ...over,
  };
  getOrchestrationDb()
    .prepare(
      `INSERT INTO task_sessions (id, jobId, taskId, sessionKey, agentId, role, recordedAt, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id as string,
      row.jobId as string,
      row.taskId as string,
      row.sessionKey as string,
      row.agentId as string | null,
      row.role as string,
      row.recordedAt as string,
      row.message as string | null,
    );
}

describe("recordTaskSession", () => {
  it("writes one append-only row with a fresh id and a current timestamp", () => {
    const before = Date.now();
    recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey: "agent:w:1", role: "claim" });
    const after = Date.now();

    const rows = rawSessions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      jobId: JOB,
      taskId: "t1",
      sessionKey: "agent:w:1",
      role: "claim",
    });
    expect(rows[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const stamped = Date.parse(rows[0].recordedAt as string);
    expect(stamped).toBeGreaterThanOrEqual(before - 1);
    expect(stamped).toBeLessThanOrEqual(after + 1);
  });

  it("appends rather than replacing: claim, link and complete leave three rows", () => {
    for (const role of ["claim", "link", "complete"] as const) {
      recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey: "agent:w:1", role });
    }
    expect(rawSessions().map((r) => r.role)).toEqual(["claim", "link", "complete"]);
  });

  it.each([
    ["agent:worker-a:sess-1", "worker-a"],
    ["agent:worker-a", "worker-a"],
    ["bare-agent-id", "bare-agent-id"],
  ])("derives the agent id from the session key %s", (sessionKey, expected) => {
    recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey, role: "claim" });
    expect(rawSessions()[0].agentId).toBe(expected);
  });

  it("leaves the agent id null when a colon-bearing key is not an agent key", () => {
    recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey: "webchat:room:1", role: "claim" });
    expect(rawSessions()[0].agentId).toBeNull();
  });

  it("prefers an explicitly supplied agent id over the key", () => {
    recordTaskSession({
      jobId: JOB,
      taskId: "t1",
      sessionKey: "agent:from-key:1",
      agentId: "explicit",
      role: "claim",
    });
    expect(rawSessions()[0].agentId).toBe("explicit");
  });

  it("binds an omitted message as null instead of throwing on undefined", () => {
    // node:sqlite rejects `undefined`; task_claim / task_complete / task_link
    // pass no message at all, and every claim threw until this coercion landed.
    expect(() =>
      recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey: "agent:w:1", role: "claim" }),
    ).not.toThrow();
    expect(rawSessions()[0].message).toBeNull();
    expect(rawSessions()[0].agentId).toBe("w");
  });

  it("writes nothing at all when the session key is missing", () => {
    recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey: null, role: "claim" });
    recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey: undefined, role: "claim" });
    recordTaskSession({ jobId: JOB, taskId: "t1", sessionKey: "", role: "claim" });

    expect(rawSessions()).toEqual([]);
  });
});

describe("listTaskSessions", () => {
  it("reads one task's timeline oldest first", () => {
    seedSession({ id: "s2", recordedAt: "2026-08-02T00:00:00.000Z", role: "link" });
    seedSession({ id: "s1", recordedAt: "2026-08-01T00:00:00.000Z", role: "claim" });
    seedSession({ id: "s3", recordedAt: "2026-08-03T00:00:00.000Z", role: "complete" });
    seedSession({ id: "other", taskId: "t2", recordedAt: "2026-08-04T00:00:00.000Z" });

    expect(listTaskSessions("t1").map((r) => r.role)).toEqual(["claim", "link", "complete"]);
  });

  it("maps the row shape and reads blank optional fields as undefined", () => {
    seedSession({ agentId: "", message: "", sessionKey: "agent:w:1" });

    const [row] = listTaskSessions("t1");
    expect(row).toMatchObject({
      id: "s1",
      jobId: JOB,
      taskId: "t1",
      sessionKey: "agent:w:1",
      role: "claim",
    });
    expect(row.agentId).toBeUndefined();
    expect(row.message).toBeUndefined();
  });

  it("answers empty for a task with no sessions", () => {
    expect(listTaskSessions("nope")).toEqual([]);
  });
});

describe("findClaimedTasksForSession", () => {
  it("returns only the tasks that session is still holding", async () => {
    await insertTask(JOB, mkTask("held", JOB, { status: "claimed", sessionKey: "agent:w:1" }));
    await insertTask(JOB, mkTask("finished", JOB, { status: "done", sessionKey: "agent:w:1" }));
    await insertTask(
      JOB,
      mkTask("someone-else", JOB, { status: "claimed", sessionKey: "agent:w:2" }),
    );
    await insertTask(JOB, mkTask("unclaimed", JOB, { status: "pending" }));

    expect(findClaimedTasksForSession("agent:w:1").map((t) => t.id)).toEqual(["held"]);
  });

  it("crosses job boundaries -- the session key is the identity, not the job", async () => {
    await insertTask(
      "job-a",
      mkTask("a1", "job-a", { status: "claimed", sessionKey: "agent:w:1" }),
    );
    await insertTask(
      "job-b",
      mkTask("b1", "job-b", { status: "claimed", sessionKey: "agent:w:1" }),
    );

    expect(
      findClaimedTasksForSession("agent:w:1")
        .map((t) => t.id)
        .toSorted(),
    ).toEqual(["a1", "b1"]);
  });

  it("answers empty for a blank key and for a key nobody holds", async () => {
    await insertTask(JOB, mkTask("t1", JOB, { status: "claimed", sessionKey: "agent:w:1" }));
    expect(findClaimedTasksForSession("")).toEqual([]);
    expect(findClaimedTasksForSession("agent:nobody:0")).toEqual([]);
  });
});

describe("listJobSessions", () => {
  beforeEach(async () => {
    await saveJob(
      mkJob(JOB, {
        team: {
          coordinator: { agentId: "coord-agent", role: "coordinator", mode: "normal" },
          members: [],
          config: { planApproval: false },
        },
      }),
    );
    await insertRun(
      mkRun("r1", JOB, {
        createdAt: "2026-08-01T00:00:00.000Z",
        coordinatorSessionKey: "agent:coord-agent:1",
      }),
    );
    await insertRun(
      mkRun("r2", JOB, {
        createdAt: "2026-08-02T00:00:00.000Z",
        coordinatorSessionKey: "agent:coord-agent:2",
      }),
    );
    await insertTask(
      JOB,
      mkTask("t1", JOB, { runId: "r1", title: "Run one task", status: "done" }),
    );
    await insertTask(JOB, mkTask("t2", JOB, { runId: "r2", title: "Run two task" }));
  });

  it("pins THIS run's coordinator, not the job's most recent", async () => {
    const rows = await listJobSessions(JOB, "r1");
    const coordinator = rows.find((r) => r.kind === "coordinator");
    expect(coordinator).toMatchObject({
      sessionKey: "agent:coord-agent:1",
      agentId: "coord-agent",
      lastActiveAt: "2026-08-01T00:00:00.000Z",
    });
    expect(coordinator!.taskId).toBeUndefined();
  });

  it("lists only the worker sessions on that run's tasks, with the task title and status", async () => {
    seedSession({
      id: "s1",
      taskId: "t1",
      sessionKey: "agent:w1:1",
      agentId: "w1",
      recordedAt: "2026-08-05T00:00:00.000Z",
    });
    seedSession({
      id: "s2",
      taskId: "t2",
      sessionKey: "agent:w2:1",
      agentId: "w2",
      recordedAt: "2026-08-06T00:00:00.000Z",
    });

    const rows = await listJobSessions(JOB, "r1");
    const workers = rows.filter((r) => r.kind === "worker");
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({
      sessionKey: "agent:w1:1",
      agentId: "w1",
      taskId: "t1",
      taskTitle: "Run one task",
      taskStatus: "done",
      lastActiveAt: "2026-08-05T00:00:00.000Z",
    });
  });

  it("collapses a session's several roles on one task into one row, at its latest stamp", async () => {
    seedSession({
      id: "s1",
      taskId: "t1",
      sessionKey: "agent:w1:1",
      agentId: "w1",
      role: "claim",
      recordedAt: "2026-08-05T00:00:00.000Z",
    });
    seedSession({
      id: "s2",
      taskId: "t1",
      sessionKey: "agent:w1:1",
      agentId: "w1",
      role: "link",
      recordedAt: "2026-08-06T00:00:00.000Z",
    });
    seedSession({
      id: "s3",
      taskId: "t1",
      sessionKey: "agent:w1:1",
      agentId: "w1",
      role: "complete",
      recordedAt: "2026-08-07T00:00:00.000Z",
    });

    const workers = (await listJobSessions(JOB, "r1")).filter((r) => r.kind === "worker");
    expect(workers).toHaveLength(1);
    expect(workers[0].lastActiveAt).toBe("2026-08-07T00:00:00.000Z");
  });

  it("keeps one row per (session, task) when an agent worked two tasks of the run", async () => {
    await insertTask(JOB, mkTask("t1b", JOB, { runId: "r1", title: "Also run one" }));
    seedSession({ id: "s1", taskId: "t1", sessionKey: "agent:w1:1", agentId: "w1" });
    seedSession({ id: "s2", taskId: "t1b", sessionKey: "agent:w1:1", agentId: "w1" });

    const workers = (await listJobSessions(JOB, "r1")).filter((r) => r.kind === "worker");
    expect(workers.map((r) => r.taskId).toSorted()).toEqual(["t1", "t1b"]);
  });

  it("does not repeat the coordinator as a worker when it also claimed a task", async () => {
    seedSession({
      id: "s1",
      taskId: "t1",
      sessionKey: "agent:coord-agent:1",
      agentId: "coord-agent",
    });

    const rows = await listJobSessions(JOB, "r1");
    expect(rows.filter((r) => r.sessionKey === "agent:coord-agent:1")).toHaveLength(1);
    expect(rows[0].kind).toBe("coordinator");
  });

  it("calls a session row with no agent id 'unknown'", async () => {
    seedSession({ id: "s1", taskId: "t1", sessionKey: "webchat:room:1", agentId: null });

    const workers = (await listJobSessions(JOB, "r1")).filter((r) => r.kind === "worker");
    expect(workers[0].agentId).toBe("unknown");
  });

  it("answers with the coordinator alone for a run whose tasks have no sessions", async () => {
    const rows = await listJobSessions(JOB, "r2");
    expect(rows.map((r) => r.kind)).toEqual(["coordinator"]);
    expect(rows[0].sessionKey).toBe("agent:coord-agent:2");
  });

  it("answers empty for a run id the job does not have", async () => {
    expect(await listJobSessions(JOB, "no-such-run")).toEqual([]);
  });
});
