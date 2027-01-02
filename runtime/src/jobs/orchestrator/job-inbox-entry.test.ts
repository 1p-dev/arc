/**
 * Job alerts reach the operator inbox.
 *
 * Three writers post "needs you" to the job mailbox: `task_fail` ("Task
 * failed"), the orchestrator's `alertOperator` ("Orchestrator alert") and
 * `run_complete` on a dirty close ("Job needs review"). Each now also writes
 * one inbox entry from source `job`, with no reply target, at normal urgency
 * or below, and keeps its mailbox copy. A repeat for the same job or task
 * updates the open entry instead of adding one; an ask is never downgraded.
 *
 * The real registry and job stores over an in-memory orchestration database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const flowBuildMocks = vi.hoisted(() => ({ getFlowBuild: vi.fn((_id: string) => null as null | { status: string }) }));
vi.mock("../../flowdown/builds/registry.js", () => ({ getFlowBuild: flowBuildMocks.getFlowBuild }));

import { createJobCloseTool } from "../../agents/tools/jobs/job-close.js";
import { createRunCompleteTool } from "../../agents/tools/jobs/run-complete.js";
import { createRunCreateTool } from "../../agents/tools/jobs/run-create.js";
import { createRunStartTool } from "../../agents/tools/jobs/run-start.js";
import { createTaskCompleteTool } from "../../agents/tools/jobs/task-complete.js";
import { createTaskFailTool } from "../../agents/tools/jobs/task-fail.js";
import {
  getOperatorRequest,
  markOperatorNoticesRead,
  notifyOperator,
  updateOperatorQuestionText,
} from "../../channels/operator/registry.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import type { Job } from "../../orchestration/types.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { cancelJob } from "../lifecycle/cancel.js";
import { rearmJobForResume } from "../lifecycle/resume.js";
import { getJob } from "../store/jobs.js";
import { listMessages } from "../store/mailbox.js";
import { updateRun } from "../store/runs.js";
import { alertOperator } from "./attention.js";
import { checkJob } from "./health-check.js";
import { jobInboxDedupeKey, postJobInboxEntry, withdrawJobInboxEntrySafely } from "./job-inbox-entry.js";

const JOB = "job-inbox-alerts";
const RUN = "run-inbox-alerts";
const TASK = "task-inbox-alerts";
const COORDINATOR = "agent:coordinator:job-inbox-alerts:run-1";

type EntryRow = {
  id: string;
  question: string;
  context: string | null;
  source: string;
  urgency: string;
  status: string;
  expectsReply: number;
  noticeUnread: number | null;
  action: string | null;
  dedupeKey: string | null;
  replyTo: string | null;
  revision: number;
  tags: string | null;
};

function entries(): EntryRow[] {
  return getDb()
    .prepare(
      `SELECT id, question, context, source, urgency, status, expectsReply, noticeUnread, action, dedupeKey, replyTo, revision, tags
       FROM operator_requests ORDER BY createdAt, rowid`,
    )
    .all() as EntryRow[];
}

function seedJob(): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt, team, workspaces)
       VALUES (?, 'Ship it', 'desc', 'active', ?, ?, ?, '[]')`,
    )
    .run(
      JOB,
      now,
      now,
      JSON.stringify({
        coordinator: { agentId: "coord", role: "coordinator", mode: "normal" },
        members: [{ agentId: "worker", role: "worker", mode: "normal" }],
        config: { planApproval: false },
      }),
    );
}

function seedTask(runId: string, status: string, id = TASK): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, sessionKey)
       VALUES (?, ?, ?, 'Compile it', 'desc', ?, 'worker', 'coordinator', ?, 'agent:worker:subagent:x')`,
    )
    .run(id, JOB, runId, status, now);
}

function seedActiveRun(): void {
  getDb()
    .prepare(
      `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", coordinatorSessionKey)
       VALUES (?, ?, 'go', ?, 'active', 0, ?)`,
    )
    .run(RUN, JOB, new Date().toISOString(), COORDINATOR);
}

/** The inbox's own rules for every job entry: from the job, buttons only, never urgent. */
function expectJobEntry(row: EntryRow): void {
  expect(JSON.parse(row.source)).toMatchObject({ kind: "job", jobId: JOB });
  expect(row.replyTo).toBeNull();
  expect(["low", "normal"]).toContain(row.urgency);
  expect(row.noticeUnread).toBe(1);
}

async function job(): Promise<Job> {
  return (await getJob(JOB))!;
}

beforeEach(() => {
  vi.clearAllMocks();
  setDbPathForTests(":memory:");
  seedJob();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("task_fail", () => {
  const fail = () => createTaskFailTool("coordinator", COORDINATOR);

  it("writes one information entry per task and keeps the mailbox copy", async () => {
    seedActiveRun();
    seedTask(RUN, "claimed");
    await fail().execute("id", { taskId: TASK, jobId: JOB, reason: "the build blew up" });

    const messages = await listMessages(JOB);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ toAgentId: "operator", inputNeeded: true, subject: "Task failed: Compile it" });

    const rows = entries();
    expect(rows).toHaveLength(1);
    expectJobEntry(rows[0]);
    expect(rows[0]).toMatchObject({
      question: "Task failed: Compile it",
      urgency: "low",
      expectsReply: 0,
      action: null,
      dedupeKey: jobInboxDedupeKey(JOB, TASK),
    });
    expect(JSON.parse(rows[0].source)).toMatchObject({ runId: RUN });
    expect(JSON.parse(rows[0].tags ?? "[]")).toContain("kind:info");
    expect(rows[0].context).toContain("the build blew up");
  });

  it("updates the same entry when the task fails again, while the mailbox gets each copy", async () => {
    seedActiveRun();
    seedTask(RUN, "claimed");
    await fail().execute("id", { taskId: TASK, jobId: JOB, reason: "first try" });
    await fail().execute("id", { taskId: TASK, jobId: JOB, reason: "second try" });

    expect(await listMessages(JOB)).toHaveLength(2);
    const rows = entries();
    expect(rows).toHaveLength(1);
    expect(rows[0].revision).toBe(2);
    expect(rows[0].context).toContain("second try");
    expect(rows[0].noticeUnread).toBe(1);
  });

  it("gives another task of the same job its own entry", async () => {
    seedActiveRun();
    seedTask(RUN, "claimed");
    seedTask(RUN, "claimed", "task-other");
    await fail().execute("id", { taskId: TASK, jobId: JOB, reason: "a" });
    await fail().execute("id", { taskId: "task-other", jobId: JOB, reason: "b" });
    expect(entries()).toHaveLength(2);
  });

  it("writes no entry when a worker bubbles an operator decision up", async () => {
    seedActiveRun();
    seedTask(RUN, "claimed");
    await fail().execute("id", { taskId: TASK, jobId: JOB, reason: "OPERATOR INPUT NEEDED: which one?" });
    expect(entries()).toHaveLength(0);
  });
});

describe("orchestrator alert", () => {
  it("writes an information entry from the job at normal urgency, beside the mailbox copy", async () => {
    await alertOperator(await job(), "Job could not start: no coordinator.");

    const messages = await listMessages(JOB);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      toAgentId: "operator",
      inputNeeded: true,
      subject: "Orchestrator alert: Ship it",
    });

    const rows = entries();
    expect(rows).toHaveLength(1);
    expectJobEntry(rows[0]);
    expect(rows[0]).toMatchObject({
      question: "Orchestrator alert: Ship it",
      context: "Job could not start: no coordinator.",
      urgency: "normal",
      expectsReply: 0,
      dedupeKey: jobInboxDedupeKey(JOB),
    });
  });

  it("writes an ask with only an Open job button when the job waits on the operator", async () => {
    await alertOperator(await job(), "Resume budget spent.", { waitsOnOperator: true });

    const rows = entries();
    expect(rows).toHaveLength(1);
    expectJobEntry(rows[0]);
    expect(rows[0]).toMatchObject({ status: "pending", urgency: "normal", expectsReply: 0 });
    expect(JSON.parse(rows[0].action ?? "null")).toEqual({
      kind: "open_path",
      path: `/jobs/${JOB}`,
      label: "Open job",
    });
  });

  it("updates one entry per job however often a flapping orchestrator alerts", async () => {
    for (let i = 0; i < 5; i += 1) {
      await alertOperator(await job(), `pass ${i}`, { waitsOnOperator: true });
    }
    expect(await listMessages(JOB)).toHaveLength(5);
    const rows = entries();
    expect(rows).toHaveLength(1);
    expect(rows[0].context).toBe("pass 4");
    expect(rows[0].revision).toBe(5);
  });

  it("keeps an unhandled task failure on that task's entry", async () => {
    seedActiveRun();
    seedTask(RUN, "claimed");
    await createTaskFailTool("coordinator", COORDINATOR).execute("id", { taskId: TASK, jobId: JOB, reason: "x" });
    await alertOperator(await job(), "Task failed with no escalation.", { taskId: TASK });

    const rows = entries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ question: "Orchestrator alert: Ship it", urgency: "normal" });
  });

  it("serialises alerts for one key, so two at once still make one entry", async () => {
    const snapshot = await job();
    await Promise.all([alertOperator(snapshot, "a"), alertOperator(snapshot, "b"), alertOperator(snapshot, "c")]);
    expect(entries()).toHaveLength(1);
    // Straight at the helper too, with no mailbox write in between to stagger them.
    await Promise.all(
      ["d", "e", "f"].map((title) => postJobInboxEntry({ jobId: JOB, taskId: TASK, title, kind: "inform" })),
    );
    const taskEntries = entries().filter((row) => row.dedupeKey === jobInboxDedupeKey(JOB, TASK));
    // One entry, carrying the last alert, and closed as information (not left waiting).
    expect(taskEntries).toHaveLength(1);
    expect(taskEntries[0]).toMatchObject({ question: "f", status: "cancelled", noticeUnread: 1 });
  });

  it("still writes the mailbox copy when the inbox write fails", async () => {
    getDb().exec("DROP TABLE operator_requests");
    await alertOperator(await job(), "still delivered");
    expect(await listMessages(JOB)).toHaveLength(1);
  });
});

describe("run_complete on a dirty close", () => {
  async function startedRun(): Promise<string> {
    const created = (await createRunCreateTool().execute("id", { jobId: JOB, instruction: "compile it" })) as {
      content: Array<{ text: string }>;
    };
    const runId = (JSON.parse(created.content[0].text) as { runId: string }).runId;
    await createRunStartTool().execute("id", { jobId: JOB, runId });
    return runId;
  }

  it("writes one Job needs review entry from the job and keeps the mailbox copy", async () => {
    const runId = await startedRun();
    seedTask(runId, "failed");
    await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "gave up" });

    const review = (await listMessages(JOB)).filter((m) => m.subject === "Job needs review: Ship it");
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({ toAgentId: "operator", inputNeeded: true });

    const rows = entries();
    expect(rows).toHaveLength(1);
    expectJobEntry(rows[0]);
    expect(rows[0]).toMatchObject({
      status: "pending",
      question: "Job needs review: Ship it",
      urgency: "normal",
      expectsReply: 0,
      dedupeKey: jobInboxDedupeKey(JOB),
    });
    expect(JSON.parse(rows[0].action ?? "null")).toMatchObject({ kind: "open_path", path: `/jobs/${JOB}` });
    expect(JSON.parse(rows[0].source)).toMatchObject({ runId });

    // Reading the review ask clears unread but keeps it pending in Waiting until the job is acted on.
    markOperatorNoticesRead([rows[0].id]);
    const afterRead = getOperatorRequest(rows[0].id);
    expect(afterRead).toMatchObject({ status: "pending" });
    expect(afterRead?.unread).toBeUndefined();
  });

  it("folds a later orchestrator alert for the same job into the same entry", async () => {
    const runId = await startedRun();
    seedTask(runId, "failed");
    await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "gave up" });
    await alertOperator(await job(), "Job finished but some runs failed.");
    expect(entries()).toHaveLength(1);
  });

  it("writes no entry on a clean close", async () => {
    const runId = await startedRun();
    seedTask(runId, "done");
    await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "done" });
    expect(entries()).toHaveLength(0);
  });
});

describe("ask and information for one key", () => {
  it("never downgrades an open ask: a later information alert updates it and it stays an ask", async () => {
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    const info = await postJobInboxEntry({ jobId: JOB, title: "Something else", kind: "inform" });

    expect(info).toEqual({ requestId: ask.requestId, outcome: "updated" });
    const rows = entries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "pending", question: "Something else", urgency: "normal" });
    expect(JSON.parse(rows[0].action ?? "null")).toMatchObject({ kind: "open_path" });
  });

  it("writes an ask as a new waiting entry over an unread information entry, which leaves Waiting", async () => {
    const info = await postJobInboxEntry({ jobId: JOB, title: "FYI", kind: "inform" });
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Now it waits on you", kind: "ask" });

    expect(ask.outcome).toBe("created");
    expect(ask.requestId).not.toBe(info.requestId);
    expect(getOperatorRequest(info.requestId)?.unread).toBeFalsy();
    const waiting = entries().filter((row) => row.status === "pending" || row.noticeUnread === 1);
    expect(waiting.map((row) => row.id)).toEqual([ask.requestId]);
  });

  it("does not lower a normal entry's urgency for a low alert", async () => {
    await postJobInboxEntry({ jobId: JOB, title: "a", kind: "inform", urgency: "normal" });
    await postJobInboxEntry({ jobId: JOB, title: "b", kind: "inform", urgency: "low" });
    expect(entries()[0].urgency).toBe("normal");
  });

  it("writes a new entry once the operator has read the old one", async () => {
    const first = await postJobInboxEntry({ jobId: JOB, title: "a", kind: "inform" });
    markOperatorNoticesRead([first.requestId]);
    const second = await postJobInboxEntry({ jobId: JOB, title: "b", kind: "inform" });
    expect(second.outcome).toBe("created");
    expect(entries()).toHaveLength(2);
  });

  it("writes a new ask once the old one is settled", async () => {
    const first = await postJobInboxEntry({ jobId: JOB, title: "a", kind: "ask" });
    getDb()
      .prepare("UPDATE operator_requests SET status = 'cancelled', noticeUnread = 0 WHERE id = ?")
      .run(first.requestId);
    const second = await postJobInboxEntry({ jobId: JOB, title: "b", kind: "ask" });
    expect(second.outcome).toBe("created");
    expect(entries()).toHaveLength(2);
  });
});

describe("registry opt-ins stay opt-in", () => {
  it("updateOperatorQuestionText refuses an unread information entry unless asked to allow it", async () => {
    const sent = await notifyOperator({
      message: "FYI",
      source: { kind: "job", jobId: JOB },
      kind: "info",
      cancelReason: "info_only",
    });
    expect(updateOperatorQuestionText({ requestId: sent.requestId, question: "changed" })).toMatchObject({
      ok: false,
      error: "already_cancelled",
    });
    expect(
      updateOperatorQuestionText({ requestId: sent.requestId, question: "changed", allowUnreadInfo: true }),
    ).toMatchObject({ ok: true });
    expect(getOperatorRequest(sent.requestId)?.question).toBe("changed");
  });

  it("updateOperatorQuestionText with the opt-in still refuses a read information entry", async () => {
    const sent = await notifyOperator({ message: "FYI", source: { kind: "job", jobId: JOB }, kind: "info" });
    markOperatorNoticesRead([sent.requestId]);
    expect(
      updateOperatorQuestionText({ requestId: sent.requestId, question: "changed", allowUnreadInfo: true }),
    ).toMatchObject({ ok: false, error: "already_cancelled" });
  });

  it("notifyOperator with a key that names a waiting entry leaves that entry open", async () => {
    const ask = await postJobInboxEntry({ jobId: JOB, title: "a", kind: "ask" });
    const sent = await notifyOperator({
      message: "FYI",
      source: { kind: "job", jobId: JOB },
      dedupeKey: jobInboxDedupeKey(JOB),
    });
    expect(sent.requestId).toBe(ask.requestId);
    expect(getOperatorRequest(ask.requestId)?.status).toBe("pending");
  });
});

describe("withdrawing an open job ask on resume or close", () => {
  it("cancels an open job ask without disturbing another job's ask", async () => {
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    const other = await postJobInboxEntry({ jobId: "job-other", title: "Other job", kind: "ask" });

    await withdrawJobInboxEntrySafely(JOB, "job_resumed");

    expect(getOperatorRequest(ask.requestId)?.status).toBe("cancelled");
    expect(getOperatorRequest(other.requestId)?.status).toBe("pending");
  });

  it("succeeds quietly when no job ask is open", async () => {
    await expect(withdrawJobInboxEntrySafely("job-missing", "job_closed")).resolves.toBeUndefined();
  });

  it("job_resume withdraws an open job ask", async () => {
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    const resumed = await rearmJobForResume({ jobId: JOB, reason: "operator answered in chat" });
    expect(resumed).toMatchObject({ status: "ok", resumed: true });
    expect(getOperatorRequest(ask.requestId)?.status).toBe("cancelled");
  });

  it("job_close withdraws an open job ask", async () => {
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    await createJobCloseTool().execute("id", { jobId: JOB, summary: "done" });
    expect(getOperatorRequest(ask.requestId)?.status).toBe("cancelled");
  });

  it("cancelJob withdraws the cancelled job's open ask without touching another job's ask", async () => {
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    const other = await postJobInboxEntry({ jobId: "job-other", title: "Other job", kind: "ask" });

    const cancelled = await cancelJob({ jobId: JOB, reason: "no longer needed" });
    expect(cancelled.status).toBe("ok");
    expect(getOperatorRequest(ask.requestId)?.status).toBe("cancelled");
    expect(getOperatorRequest(other.requestId)?.status).toBe("pending");
  });

  it("run_complete on a clean finish withdraws the job's open ask without touching another job's ask", async () => {
    const created = (await createRunCreateTool().execute("id", { jobId: JOB, instruction: "compile it" })) as {
      content: Array<{ text: string }>;
    };
    const runId = (JSON.parse(created.content[0].text) as { runId: string }).runId;
    await createRunStartTool().execute("id", { jobId: JOB, runId });
    seedTask(runId, "done");
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    const other = await postJobInboxEntry({ jobId: "job-other", title: "Other job", kind: "ask" });

    await createRunCompleteTool().execute("id", { jobId: JOB, runId, summary: "all green" });
    expect((await job()).status).toBe("completed");
    expect(getOperatorRequest(ask.requestId)?.status).toBe("cancelled");
    expect(getOperatorRequest(other.requestId)?.status).toBe("pending");
  });

  it("task_complete on a clean finish withdraws the job's open ask without touching another job's ask", async () => {
    const created = (await createRunCreateTool().execute("id", { jobId: JOB, instruction: "compile it" })) as {
      content: Array<{ text: string }>;
    };
    const runId = (JSON.parse(created.content[0].text) as { runId: string }).runId;
    await createRunStartTool().execute("id", { jobId: JOB, runId });
    seedTask(runId, "claimed");
    await updateRun(runId, { status: "done" });
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    const other = await postJobInboxEntry({ jobId: "job-other", title: "Other job", kind: "ask" });

    await createTaskCompleteTool("agent:worker:subagent:x").execute("id", {
      taskId: TASK,
      jobId: JOB,
      result: "retried and passed",
    });
    expect((await job()).status).toBe("completed");
    expect(getOperatorRequest(ask.requestId)?.status).toBe("cancelled");
    expect(getOperatorRequest(other.requestId)?.status).toBe("pending");
  });

  it("health-check auto-completion withdraws the job's open ask without touching another job's ask", async () => {
    const created = (await createRunCreateTool().execute("id", { jobId: JOB, instruction: "compile it" })) as {
      content: Array<{ text: string }>;
    };
    const runId = (JSON.parse(created.content[0].text) as { runId: string }).runId;
    await createRunStartTool().execute("id", { jobId: JOB, runId });
    seedTask(runId, "done");
    await updateRun(runId, { status: "done" });
    const ask = await postJobInboxEntry({ jobId: JOB, title: "Waiting on you", kind: "ask" });
    const other = await postJobInboxEntry({ jobId: "job-other", title: "Other job", kind: "ask" });

    const log = createTaggedLogger({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }, "orch");
    await checkJob(await job(), log);
    expect((await job()).status).toBe("completed");
    expect(getOperatorRequest(ask.requestId)?.status).toBe("cancelled");
    expect(getOperatorRequest(other.requestId)?.status).toBe("pending");
  });
});
