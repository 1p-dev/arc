/**
 * The four task tools that had no test at all:
 * `task_attach`, `task_link_session`, `task_drop` and `task_fail`.
 *
 * They share a guard chain -- find the task, authorise the lane, refuse a
 * worker with a cancellation on record -- and differ in what they write. The
 * differences are the contract:
 *
 *   - `task_drop` means "this no longer needs doing". It terminalises the
 *     worker as `cancelled`, and deliberately sends NO operator alert: a drop
 *     is an orchestration decision, not an error.
 *   - `task_fail` means "the worker tried and could not". It terminalises as
 *     `failed` and DOES alert the operator -- unless the reason opens with
 *     `OPERATOR INPUT NEEDED`, which is a worker bubbling a decision up to its
 *     coordinator rather than reporting a failure.
 *   - `task_link_session` writes one column, because the whole-array save it
 *     replaced let two workers linking seconds apart overwrite each other's
 *     claim with a stale snapshot (job 005b8509).
 *   - `task_attach` appends to the artifact list rather than replacing it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../easy-db/orchestration-store.js";
import { listMessages } from "../../../jobs/store/mailbox.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import {
  getWorkerRunBySession,
  markWorkerTerminal,
  recordWorkerSpawn,
} from "../../../jobs/store/worker-ledger.js";
import { createTaskAttachTool } from "./task-attach.js";
import { createTaskLinkSessionTool } from "./task-link-session.js";
import { createTaskDropTool } from "./task-drop.js";
import { createTaskFailTool } from "./task-fail.js";

const JOB = "job-task-tools";
const RUN = "run-task-tools";
const TASK = "task-task-tools";
const COORDINATOR = "agent:coordinator:job-task-tools:run-1";
const WORKER = "agent:worker:job-task-tools:task-1";

function body(result: unknown): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
  return JSON.parse(text) as Record<string, unknown>;
}

function seed(taskStatus = "claimed"): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
     VALUES (?, 'job', 'desc', 'active', ?, ?)`,
  ).run(JOB, now, now);
  db.prepare(
    `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", coordinatorSessionKey)
     VALUES (?, ?, 'go', ?, 'active', 0, ?)`,
  ).run(RUN, JOB, now, COORDINATOR);
  db.prepare(
    `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, sessionKey)
     VALUES (?, ?, ?, 'Ship the thing', 'desc', ?, 'worker', 'coordinator', ?, ?)`,
  ).run(TASK, JOB, RUN, taskStatus, now, WORKER);
}

async function task() {
  return (await listTasks(JOB)).find((t) => t.id === TASK)!;
}

beforeEach(() => {
  vi.clearAllMocks();
  setDbPathForTests(":memory:");
  seed();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("task_attach", () => {
  it("appends an artifact carrying its kind, title, content and author", async () => {
    const result = await createTaskAttachTool("worker").execute("id", {
      taskId: TASK,
      jobId: JOB,
      kind: "file_diff",
      title: "the patch",
      content: "--- a\n+++ b",
      mimeType: "text/x-diff",
    });

    expect(body(result)).toMatchObject({ attached: true, taskId: TASK });
    const artifacts = (await task()).artifacts!;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      kind: "file_diff",
      title: "the patch",
      content: "--- a\n+++ b",
      mimeType: "text/x-diff",
      createdBy: "worker",
    });
    expect(artifacts[0]!.id).toBeTruthy();
    expect(Date.parse(artifacts[0]!.createdAt)).not.toBeNaN();
  });

  it("APPENDS rather than replacing, so a second attachment keeps the first", async () => {
    const tool = createTaskAttachTool("worker");
    const args = { taskId: TASK, jobId: JOB, kind: "note", content: "x" };
    await tool.execute("id", { ...args, title: "first" });
    await tool.execute("id", { ...args, title: "second" });

    expect((await task()).artifacts!.map((a) => a.title)).toEqual(["first", "second"]);
  });

  it("records an unknown author rather than an empty one", async () => {
    await createTaskAttachTool().execute("id", {
      taskId: TASK,
      jobId: JOB,
      kind: "note",
      title: "t",
      content: "c",
    });
    expect((await task()).artifacts![0]!.createdBy).toBe("unknown");
  });

  it("refuses a task that is not on the job", async () => {
    const result = await createTaskAttachTool("worker").execute("id", {
      taskId: "task-missing",
      jobId: JOB,
      kind: "note",
      title: "t",
      content: "c",
    });
    expect(body(result)).toMatchObject({ error: "not_found" });
  });
});

describe("task_link_session", () => {
  it("links the calling session and records the link on every surface", async () => {
    recordWorkerSpawn({
      jobId: JOB,
      runId: RUN,
      taskId: TASK,
      agentId: "worker",
      workerSessionKey: WORKER,
    } as never);

    const result = await createTaskLinkSessionTool("worker", WORKER).execute("id", {
      taskId: TASK,
      jobId: JOB,
    });

    expect(body(result)).toEqual({ linked: true, taskId: TASK, sessionKey: WORKER });
    expect((await task()).sessionKey).toBe(WORKER);
    const activities = getDb()
      .prepare(`SELECT kind FROM activities WHERE taskId = ?`)
      .all(TASK) as Array<{ kind: string }>;
    expect(activities.map((a) => a.kind)).toContain("session_linked");
  });

  it("prefers an explicit session key over the calling context", async () => {
    const explicit = "agent:worker:job-task-tools:explicit";
    await createTaskLinkSessionTool("worker", WORKER).execute("id", {
      taskId: TASK,
      jobId: JOB,
      sessionKey: explicit,
    });
    expect((await task()).sessionKey).toBe(explicit);
  });

  it("refuses when it has no session key from either source", async () => {
    const result = await createTaskLinkSessionTool("worker").execute("id", {
      taskId: TASK,
      jobId: JOB,
    });
    expect(body(result)).toMatchObject({ error: "no_session" });
  });

  it("refuses a worker with a cancellation on record", async () => {
    recordWorkerSpawn({
      jobId: JOB,
      runId: RUN,
      taskId: TASK,
      agentId: "worker",
      workerSessionKey: WORKER,
    } as never);
    // A cancellation is recorded as a `cancelled` ledger row; that IS the flag.
    markWorkerTerminal({ workerSessionKey: WORKER, status: "cancelled" } as never);

    const result = await createTaskLinkSessionTool("worker", WORKER).execute("id", {
      taskId: TASK,
      jobId: JOB,
    });
    expect(body(result)).toMatchObject({ error: "worker_cancelled" });
  });

  it("writes ONE column, so a concurrent link cannot clobber a sibling field", async () => {
    // Job 005b8509: the whole-array save let two workers linking seconds apart
    // overwrite each other with a stale snapshot. The control is a field the
    // link does not touch surviving a link that happens after it changed.
    await createTaskLinkSessionTool("worker", WORKER).execute("id", { taskId: TASK, jobId: JOB });
    getDb().prepare(`UPDATE tasks SET result = 'set by someone else' WHERE id = ?`).run(TASK);
    await createTaskLinkSessionTool("worker", "agent:worker:second").execute("id", {
      taskId: TASK,
      jobId: JOB,
    });

    const after = await task();
    expect(after.sessionKey).toBe("agent:worker:second");
    expect(after.result).toBe("set by someone else");
  });
});

describe("task_drop", () => {
  const drop = (session = COORDINATOR) => createTaskDropTool("coordinator", session);

  it("terminalises the task as dropped, with the reason", async () => {
    const result = await drop().execute("id", { taskId: TASK, jobId: JOB, reason: "plan changed" });

    expect((body(result) as { status: string }).status).toBe("dropped");
    const after = await task();
    expect(after.status).toBe("dropped");
    expect(after.result).toBe("plan changed");
    expect(after.completedAt).toBeTruthy();
  });

  it("sends NO operator alert: a drop is a decision, not an error", async () => {
    // The whole distinction from task_fail, and the reason both tools exist.
    await drop().execute("id", { taskId: TASK, jobId: JOB, reason: "superseded" });
    expect(await listMessages(JOB)).toHaveLength(0);
  });

  it("terminalises the worker ledger row as cancelled, not failed", async () => {
    recordWorkerSpawn({
      jobId: JOB,
      runId: RUN,
      taskId: TASK,
      agentId: "worker",
      workerSessionKey: WORKER,
    } as never);
    await drop(WORKER).execute("id", { taskId: TASK, jobId: JOB, reason: "not needed" });
    expect(getWorkerRunBySession(WORKER)?.status).toBe("cancelled");
  });

  it("refuses a task that is already terminal", async () => {
    await drop().execute("id", { taskId: TASK, jobId: JOB, reason: "first" });
    const again = await drop().execute("id", { taskId: TASK, jobId: JOB, reason: "second" });

    expect(body(again)).toMatchObject({ error: "invalid_status" });
    expect((await task()).result).toBe("first");
  });

  it("refuses another run's coordinator", async () => {
    const result = await drop("agent:coordinator:job-task-tools:run-2").execute("id", {
      taskId: TASK,
      jobId: JOB,
      reason: "superseded",
    });
    expect(body(result)).toMatchObject({ error: "not_authorised" });
    expect((await task()).status).toBe("claimed");
  });

  it("refuses a task that is not on the job", async () => {
    const result = await drop().execute("id", { taskId: "nope", jobId: JOB, reason: "x" });
    expect(body(result)).toMatchObject({ error: "not_found" });
  });
});

describe("task_fail", () => {
  const fail = (session = COORDINATOR) => createTaskFailTool("coordinator", session);

  it("terminalises the task as failed and alerts the operator", async () => {
    await fail().execute("id", { taskId: TASK, jobId: JOB, reason: "the build blew up" });

    expect((await task()).status).toBe("failed");
    const messages = await listMessages(JOB);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      toAgentId: "operator",
      inputNeeded: true,
      alertKind: "task_failure",
      subject: "Task failed: Ship the thing",
    });
    expect(messages[0]!.body).toContain("the build blew up");
    expect(messages[0]!.body).toContain(RUN);
  });

  it("skips the alert when a worker is bubbling an operator decision upward", async () => {
    // Not a failure to surface: the coordinator reads it off the wake and
    // either resolves it or escalates with job_request_input.
    await fail().execute("id", {
      taskId: TASK,
      jobId: JOB,
      reason: "OPERATOR INPUT NEEDED: which invoice template?",
    });

    expect((await task()).status).toBe("failed");
    expect(await listMessages(JOB)).toHaveLength(0);
  });

  it("matches the marker case-insensitively and after leading space", async () => {
    await fail().execute("id", {
      taskId: TASK,
      jobId: JOB,
      reason: "  operator input needed: which template?",
    });
    expect(await listMessages(JOB)).toHaveLength(0);
  });

  it("terminalises the worker ledger row as failed", async () => {
    recordWorkerSpawn({
      jobId: JOB,
      runId: RUN,
      taskId: TASK,
      agentId: "worker",
      workerSessionKey: WORKER,
    } as never);
    await fail(WORKER).execute("id", { taskId: TASK, jobId: JOB, reason: "died" });
    expect(getWorkerRunBySession(WORKER)?.status).toBe("failed");
  });

  it("refuses another run's coordinator", async () => {
    const result = await fail("agent:coordinator:job-task-tools:run-2").execute("id", {
      taskId: TASK,
      jobId: JOB,
      reason: "x",
    });
    expect(body(result)).toMatchObject({ error: "not_authorised" });
    expect((await task()).status).toBe("claimed");
  });

  it("ignores a late call from a worker with a cancellation on record", async () => {
    recordWorkerSpawn({
      jobId: JOB,
      runId: RUN,
      taskId: TASK,
      agentId: "worker",
      workerSessionKey: WORKER,
    } as never);
    // A cancellation is recorded as a `cancelled` ledger row; that IS the flag.
    markWorkerTerminal({ workerSessionKey: WORKER, status: "cancelled" } as never);

    const result = await fail(WORKER).execute("id", { taskId: TASK, jobId: JOB, reason: "late" });
    expect(body(result)).toMatchObject({ error: "worker_cancelled" });
    expect((await task()).status).toBe("claimed");
  });
});
