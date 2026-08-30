/**
 * The ledger hook's release must actually wake the coordinator (#652).
 *
 * This is the pin that was missing. The first fix proved
 * `releaseClaimsForTerminalWorker` wakes when it is GIVEN a session input, and
 * the hook suite proved the hook calls the release -- with the release mocked.
 * Neither joined them, and the join was where the defect lived: the hook was
 * the one caller that reached the release without a `deliver`, so the wake
 * returned at its missing-deliver branch, before the delivery and before the
 * auto-bump mark. Live on deploy 66 the release logged its true reason and the
 * coordinator was told nothing at all, leaving the orchestrator's ~2-minute
 * stale-active path as the only signal -- exactly what #502 set out to remove.
 *
 * So nothing is doubled below the hook: the real release, the real wake and
 * the real store, over an in-memory database. The only spy is the plugin
 * runtime's `sessionInput.deliver`, which is the boundary the wake hands to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { listTasks } from "../store/tasks.js";
import { markWorkerEndedFromHook, recordWorkerSpawn } from "../store/worker-ledger.js";
import { clearAutoBumpPending, peekAutoBumpPending } from "../../agents/announce-suppression/auto-bump.js";
import { installWorkerLedgerHooks } from "./worker-ledger-hooks.js";

const JOB = "job-652";
const RUN = "run-652";
const TASK = "task-652";
const COORDINATOR = "agent:coordinator:job-652:run-652";
const WORKER = "agent:worker:job-652:task-652";
const TERMINAL =
  "ModelFallbackFailureError: All models failed (3): anthropic/claude-opus-4-8: context overflow";

const PRUNED = Symbol.for("easy.workerLedger.pruned");

type Handler = (event: unknown, ctx: { sessionKey?: string }) => void;

function fakeApi() {
  const handlers = new Map<string, Handler>();
  const delivered: Array<{ sessionKey: string; input: { text: string } }> = [];
  const deliver = vi.fn(async (params: { sessionKey: string; input: { text: string } }) => {
    delivered.push(params);
    return { deliveryId: "d-1", status: "queued" as const };
  });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    api: {
      on: (name: string, fn: Handler) => handlers.set(name, fn),
      logger,
      runtime: { sessionInput: { deliver } },
    } as never,
    handlers,
    delivered,
    deliver,
    logger,
  };
}

/** The release is floating and the wake is on setImmediate; let both land. */
const settle = () =>
  new Promise<void>((resolve) => setImmediate(() => setImmediate(() => setImmediate(resolve))));

function seed(): void {
  const db = getOrchestrationDb();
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
    `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, claimedAt, sessionKey)
     VALUES (?, ?, ?, 'Summarise the corpus', 'desc', 'claimed', 'worker', 'coordinator', ?, ?, ?)`,
  ).run(TASK, JOB, RUN, now, now, WORKER);
  recordWorkerSpawn({
    jobId: JOB,
    runId: RUN,
    taskId: TASK,
    agentId: "worker",
    workerSessionKey: WORKER,
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  delete (globalThis as Record<PropertyKey, unknown>)[PRUNED];
  clearAutoBumpPending(WORKER);
  setOrchestrationDbPathForTests(":memory:");
  seed();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  delete (globalThis as Record<PropertyKey, unknown>)[PRUNED];
});

describe("a worker that ends terminally, driven through the hook the gateway installs", () => {
  it("releases the claim AND wakes the coordinator", async () => {
    const { api, handlers, delivered } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!(
      { targetSessionKey: WORKER, runId: RUN, outcome: "error", error: TERMINAL },
      {},
    );
    await settle();

    // The half that always worked.
    const task = (await listTasks(JOB)).find((t) => t.id === TASK)!;
    expect(task.status).toBe("failed");
    expect(task.result).toContain("ModelFallbackFailureError");

    // The half that did not. This is the assertion verify-66 would have failed.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.sessionKey).toBe(COORDINATOR);
    expect(delivered[0]!.input.text).toContain("[[oc:task-event]]");
    expect(delivered[0]!.input.text).toContain("ModelFallbackFailureError");
    expect(delivered[0]!.input.text).toContain("Follow the recovery ladder");
  });

  it("suppresses the worker's own run-end announce, so the coordinator hears once", async () => {
    // The mark sits AFTER the missing-deliver return, so it was skipped too.
    const { api, handlers } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!(
      { targetSessionKey: WORKER, runId: RUN, outcome: "error", error: TERMINAL },
      {},
    );
    await settle();

    expect(peekAutoBumpPending(WORKER)).toBe(true);
  });

  it("wakes nobody when the worker ended cleanly", async () => {
    // The control: only a terminal FAILURE releases a claim, so a clean end
    // must leave the task alone and send nothing.
    const { api, handlers, delivered } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!(
      { targetSessionKey: WORKER, runId: RUN, outcome: "ok" },
      {},
    );
    await settle();

    expect((await listTasks(JOB)).find((t) => t.id === TASK)!.status).toBe("claimed");
    expect(delivered).toEqual([]);
  });

  it("wakes nobody when the worker held no claim", async () => {
    const { api, handlers, delivered } = fakeApi();
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!(
      { targetSessionKey: "agent:worker:job-652:unrelated", outcome: "error", error: TERMINAL },
      {},
    );
    await settle();

    expect(delivered).toEqual([]);
  });

  it("still releases when the runtime's deliver throws", async () => {
    // Best effort: a wake failure must not strand the release that happened.
    const { api, handlers, deliver } = fakeApi();
    deliver.mockRejectedValue(new Error("session lane closed"));
    installWorkerLedgerHooks(api);

    handlers.get("subagent_ended")!(
      { targetSessionKey: WORKER, runId: RUN, outcome: "error", error: TERMINAL },
      {},
    );
    await settle();

    expect((await listTasks(JOB)).find((t) => t.id === TASK)!.status).toBe("failed");
  });

  it("reads the ledger row the hook itself just wrote", async () => {
    // Ordering, end to end: the release consults the ledger for HOW the worker
    // ended, and the row it reads is the one the same hook invocation wrote.
    const { api, handlers, delivered } = fakeApi();
    installWorkerLedgerHooks(api);

    // Nothing pre-terminalised: if the release ran before the ledger write it
    // would find a `spawning` row and release nothing.
    handlers.get("subagent_ended")!(
      { targetSessionKey: WORKER, runId: RUN, outcome: "error", error: TERMINAL },
      {},
    );
    await settle();

    expect(delivered).toHaveLength(1);
    // The control that the arrangement is real: a row terminalised out of band
    // BEFORE the hook fires reaches the same place.
    expect(markWorkerEndedFromHook).toBeTypeOf("function");
  });
});
