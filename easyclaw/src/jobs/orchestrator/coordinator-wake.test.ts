/**
 * Waking the coordinator on a task lifecycle event . 247 lines with no test of any
 * kind until chunk 19 moved it.
 *
 * The dead time it exists to remove, measured on job 168b573d (2026-05-21):
 * `task_complete` at 23:20:18, and no coordinator action until the
 * orchestrator's stale-active nudge two minutes later. The coordinator learns
 * about a transition through the announce flow, which fires when the WORKER's
 * run ends -- and a worker routinely keeps running for tens of seconds after
 * the tool call, then the announce retries for up to 35s before giving up.
 * So the tool fires an immediate `[[oc:task-event]]` continuation instead.
 *
 * What is pinned: the marker and its payload, the per-event guidance a
 * coordinator acts on, the synchronous auto-bump mark that stops the same
 * event arriving twice, and every path that gives up quietly rather than
 * throwing out of a tool call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { recordWorkerSpawn } from "../store/worker-ledger.js";
import {
  clearAutoBumpPending,
  peekAutoBumpPending,
} from "../../agents/announce-suppression/auto-bump.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import { TASK_EVENT_MARKER, wakeCoordinatorForTaskEvent } from "./coordinator-wake.js";

const JOB = "job-wake";
const RUN = "run-wake";
const TASK = "task-wake";
const COORDINATOR = "agent:coordinator:job-wake:run-wake";
const WORKER = "agent:worker:job-wake:task-wake";

type Delivered = Parameters<
  NonNullable<Parameters<typeof wakeCoordinatorForTaskEvent>[0]["sessionInputDeliver"]>
>[0];

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};
const taggedLogger = logger as unknown as TaggedLogger;

/** The nudge is scheduled with setImmediate; let it land. */
const settle = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

function arrange(options: { coordinatorSessionKey?: string | null } = {}): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
     VALUES (?, 'job', 'desc', 'active', ?, ?)`,
  ).run(JOB, now, now);
  const coordinator =
    options.coordinatorSessionKey === undefined ? COORDINATOR : options.coordinatorSessionKey;
  db.prepare(
    `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", coordinatorSessionKey)
     VALUES (?, ?, 'go', ?, 'active', 0, ?)`,
  ).run(RUN, JOB, now, coordinator);
  db.prepare(
    `INSERT INTO tasks (id, jobId, runId, title, description, status, createdBy, createdAt)
     VALUES (?, ?, ?, 'Ship the thing', 'desc', 'claimed', 'coordinator', ?)`,
  ).run(TASK, JOB, RUN, now);
}

function deliverSpy(status: "queued" | "dropped" = "queued") {
  const calls: Delivered[] = [];
  const fn = vi.fn(async (params: Delivered) => {
    calls.push(params);
    return { deliveryId: "d-1", status };
  });
  return { fn, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The auto-bump tracker is process-wide and its peek does not consume, so a
  // mark left by an earlier case would answer for the next one.
  clearAutoBumpPending(WORKER);
  setDbPathForTests(":memory:");
  arrange();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("wakeCoordinatorForTaskEvent", () => {
  it("delivers the marker, the payload and the completion guidance to the coordinator", async () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    expect(deliver.fn).toHaveBeenCalledTimes(1);
    const sent = deliver.calls[0]!;
    expect(sent.sessionKey).toBe(COORDINATOR);
    expect(sent.input.kind).toBe("user");
    expect(sent.input.text.startsWith(`${TASK_EVENT_MARKER} `)).toBe(true);

    const payload = JSON.parse(sent.input.text.slice(TASK_EVENT_MARKER.length + 1).split("\n\n")[0]!);
    expect(payload).toEqual({
      type: "completed",
      taskId: TASK,
      jobId: JOB,
      taskTitle: "Ship the thing",
    });
    expect(sent.input.text).toContain("Read job_status");
    expect(sent.input.text).toContain("task_spawn_worker");
    expect(sent.input.text).toContain("run_complete");
  });

  it("gives a failed task the recovery ladder, not the dispatch instruction", async () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "failed",
      reason: "worker died",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    const text = deliver.calls[0]!.input.text;
    expect(text).toContain("Follow the recovery ladder");
    expect(text).toContain("recoveryAttempts");
    expect(JSON.parse(text.slice(TASK_EVENT_MARKER.length + 1).split("\n\n")[0]!).reason).toBe(
      "worker died",
    );
  });

  it("tells the coordinator a dropped task simply left the board", async () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "dropped",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    expect(deliver.calls[0]!.input.text).toContain("no longer needed");
  });

  it("truncates a long reason rather than sending it whole", async () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "failed",
      reason: "x".repeat(500),
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    const payload = JSON.parse(
      deliver.calls[0]!.input.text.slice(TASK_EVENT_MARKER.length + 1).split("\n\n")[0]!,
    );
    expect(payload.reason).toHaveLength(200);
  });

  it("carries the inter-session provenance and the team-chat record", async () => {
    recordWorkerSpawn({
      jobId: JOB,
      runId: RUN,
      taskId: TASK,
      agentId: "worker",
      workerSessionKey: WORKER,
      spawnIdempotencyKey: "spawn-key-1",
    } as never);
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      workerSessionKey: WORKER,
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    const sent = deliver.calls[0]!;
    expect(sent.input.inputProvenance).toEqual({
      kind: "inter_session",
      sourceSessionKey: WORKER,
      sourceTool: "task_event",
    });
    const record = sent.input.teamChat!.record;
    expect(record.threadId).toBe(`job:${JOB}:events`);
    expect(record.fromAgentId).toBe("worker");
    expect(record.fromSessionKey).toBe(WORKER);
    expect(record.toAgentId).toBe("coordinator");
    expect(record.toSessionKey).toBe(COORDINATOR);
    expect(record.deliveryMode).toBe("wake");
    expect(record.direction).toBe("incoming");
    expect(record.jobId).toBe(JOB);
    expect(record.taskId).toBe(TASK);
    // The reply threads under the spawn the worker came from.
    expect(record.replyTo).toEqual(["spawn-key-1"]);
  });

  it("attributes an unsourced event to the job itself when no worker is named", async () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    const sent = deliver.calls[0]!;
    expect(sent.input.teamChat!.record.fromSessionKey).toBe(`agent:job:internal:${JOB}`);
    expect(sent.input.teamChat!.record.fromAgentId).toBe("job");
    expect(sent.input.teamChat!.record.replyTo).toBeUndefined();
  });

  it("gives every nudge its own idempotency key", async () => {
    const deliver = deliverSpy();
    const fire = () =>
      wakeCoordinatorForTaskEvent({
        jobId: JOB,
        taskId: TASK,
        taskTitle: "Ship the thing",
        eventType: "completed",
        sessionInputDeliver: deliver.fn,
        logger: taggedLogger,
      });
    fire();
    fire();
    await settle();

    expect(deliver.calls).toHaveLength(2);
    // Deliberately NOT batched: the cost of a duplicate nudge is one extra
    // turn, the cost of a missed one is another two-minute timeout.
    expect(deliver.calls[0]!.idempotencyKey).not.toBe(deliver.calls[1]!.idempotencyKey);
    for (const call of deliver.calls) {
      expect(call.idempotencyKey.startsWith(`task-event:${JOB}:${TASK}:completed:`)).toBe(true);
    }
  });

  it("marks the worker's auto-bump SYNCHRONOUSLY, before the nudge is scheduled", () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      workerSessionKey: WORKER,
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });

    // No await: the worker may emit its final response any moment, and the
    // announce that follows must already find the marker. This is what stops
    // the coordinator being told twice.
    expect(peekAutoBumpPending(WORKER)).toBe(true);
    expect(deliver.fn).not.toHaveBeenCalled();
  });

  it("marks nothing when no worker session is named", () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    expect(peekAutoBumpPending(WORKER)).toBe(false);
  });
});

describe("the paths that give up quietly", () => {
  it("warns and returns when the session-input runtime is unavailable", () => {
    // Some tool-factory contexts have no subagent runtime. Falling back to the
    // orchestrator's stale-active path costs ~2 minutes instead of ~5 seconds,
    // which is acceptable -- but it must be visible, never silent.
    expect(() =>
      wakeCoordinatorForTaskEvent({
        jobId: JOB,
        taskId: TASK,
        taskTitle: "Ship the thing",
        eventType: "completed",
        workerSessionKey: WORKER,
        logger: taggedLogger,
      }),
    ).not.toThrow();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "coord-wake-session-input-missing" }),
      expect.stringContaining("falling back to orchestrator stale-active nudge"),
    );
    // It returns BEFORE marking, so the eventual announce is not suppressed --
    // which is right: nothing else is going to tell the coordinator.
    expect(peekAutoBumpPending(WORKER)).toBe(false);
  });

  it("skips a run whose coordinator session was never recorded", async () => {
    closeDb();
    setDbPathForTests(":memory:");
    arrange({ coordinatorSessionKey: null });
    const deliver = deliverSpy();

    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    expect(deliver.fn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "coord-wake-no-coordinator" }),
      expect.stringContaining("skipping completed nudge"),
    );
  });

  it("skips an orphan task that belongs to no run on the job", async () => {
    const deliver = deliverSpy();
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: "task-that-does-not-exist",
      taskTitle: "Ship the thing",
      eventType: "completed",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    expect(deliver.fn).not.toHaveBeenCalled();
  });

  it("warns rather than throwing when delivery fails", async () => {
    const deliver = vi.fn(async () => {
      throw new Error("session lane closed");
    });
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      sessionInputDeliver: deliver as never,
      logger: taggedLogger,
    });
    await settle();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "coord-wake-deliver-failed" }),
      expect.stringContaining("session lane closed"),
    );
  });

  it("treats a DROPPED receipt as a failure, not a delivery", async () => {
    // A dropped input never reaches the coordinator, so reporting it as
    // delivered would hide exactly the two-minute stall this exists to remove.
    const deliver = deliverSpy("dropped");
    wakeCoordinatorForTaskEvent({
      jobId: JOB,
      taskId: TASK,
      taskTitle: "Ship the thing",
      eventType: "completed",
      sessionInputDeliver: deliver.fn,
      logger: taggedLogger,
    });
    await settle();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "coord-wake-deliver-failed" }),
      expect.stringContaining("dropped"),
    );
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.objectContaining({ evt: "coord-wake-delivered" }),
      expect.anything(),
    );
  });
});
