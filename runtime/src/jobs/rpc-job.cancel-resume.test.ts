import * as path from "node:path";
/**
 * Stop and Resume on the job page, as runtime methods.
 *
 * The job page (ui commit 5ebb96833) offers Stop, Resume and Close, and calls
 * `job.cancel`, `job.resume` and `job.close` for them. Only `job.close`
 * existed: cancel and resume were agent tools and nothing else, so two of the
 * three buttons reported the runtime's "unknown method" back to the operator.
 *
 * What is pinned here is the pair of RPCs AND the fact that they are not a
 * second implementation. Cancelling a job is a sequence -- durable writes
 * first, cooperative stops after, and a response that may only claim the stop
 * was requested -- and resume has one refusal it must never soften. Both now
 * live in `jobs/lifecycle/`, so the last test in each block asks the tool the
 * same question as the RPC and expects the same answer, which is the assertion
 * that fails first if anyone copies the body back out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJobCancelTool } from "../agents/tools/jobs/job-cancel.js";
import { createJobResumeTool } from "../agents/tools/jobs/job-resume.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { registerJobRpcs } from "./rpc-job.js";
import { getJob, saveJob } from "./store/jobs.js";
import { listRuns, saveRuns } from "./store/runs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, mkTask } from "./store/store-test-support.js";
import { listTasks, saveTasks } from "./store/tasks.js";
import { recordWorkerSpawn } from "./store/worker-ledger.js";

let directory: string | undefined;
let handlers: Map<string, (ctx: any) => unknown>;
let deliver: ReturnType<typeof vi.fn>;

/**
 * A connected runtime client, as the request layer hands one to a handler. The
 * caller identity a `job.cancel` reports is read off this, so the pins that
 * care about it have to supply one.
 */
function connectedClient(clientId: string) {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: { id: clientId, displayName: "someone's browser" },
    },
  };
}

async function call(method: string, params: Record<string, unknown>, client?: unknown) {
  const handler = handlers.get(method);
  if (!handler) {
    throw new Error(`${method} is not registered`);
  }
  let response: { ok: boolean; payload?: any } | undefined;
  await handler({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  });
  if (!response) {
    throw new Error(`${method} did not respond`);
  }
  return response;
}

/** An active job with one active run and one claimed task on it. */
async function seedLiveJob(jobId: string) {
  await saveJob(mkJob(jobId));
  await saveRuns(jobId, [mkRun("run-1", jobId, { status: "active" })]);
  await saveTasks(jobId, [mkTask("task-1", jobId, { status: "claimed" })]);
}

/** A live worker on that job, so a cancellation has somewhere to send a stop. */
function seedLiveWorker(jobId: string, workerSessionKey: string) {
  recordWorkerSpawn({
    jobId,
    runId: "run-1",
    taskId: "task-1",
    agentId: "worker",
    workerSessionKey,
  } as never);
}

/** The stop text a cancellation delivered to one worker session. */
function workerStopText(workerSessionKey: string): string {
  const delivery = deliver.mock.calls
    .map(([params]) => params)
    .find((params) => params?.sessionKey === workerSessionKey);
  if (!delivery) {
    throw new Error(`no stop was delivered to ${workerSessionKey}`);
  }
  return String(delivery.input?.text ?? "");
}

/** Parse the JSON envelope an agent tool returns. */
function toolPayload(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  directory = makeTempStoreDir("rpc-job-cancel-resume");
  setDbPathForTests(path.join(directory, "orchestration.db"));
  handlers = new Map();
  deliver = vi.fn().mockResolvedValue({ deliveryId: "d-1", status: "queued" });
  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: (ctx: any) => unknown) => handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: {
      sessionInput: { deliver },
      subagent: { run: vi.fn(async () => ({ runId: "r-1" })) },
    },
  } as never);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  dropTempStore(directory);
  directory = undefined;
});

describe("job.cancel", () => {
  it("cancels the live board and says only that the stop was requested", async () => {
    await seedLiveJob("live");

    const { ok, payload } = await call("job.cancel", { jobId: "live", reason: "operator pressed Stop" });

    expect(ok).toBe(true);
    expect(payload.ok).toBe(true);
    expect(payload.status).toBe("cancelled");
    // Cancellation RETURNS BEFORE the workers stop. A payload that said
    // "cancelled: true" would be claiming an outcome this call never waited
    // for (#461), so the honest word has to survive the trip through the RPC.
    expect(payload.cancellation).toBe("requested");
    expect(payload.runsCancelled).toBe(1);
    expect(payload.tasksCancelled).toBe(1);

    expect((await getJob("live"))?.status).toBe("cancelled");
    expect((await listRuns("live"))[0].status).toBe("cancelled");
    expect((await listTasks("live"))[0].status).toBe("cancelled");
  });

  it("destroys nothing, so the run and task rows are still there to resume", async () => {
    await seedLiveJob("reversible");

    await call("job.cancel", { jobId: "reversible", reason: "stop for now" });

    expect(await listRuns("reversible")).toHaveLength(1);
    expect(await listTasks("reversible")).toHaveLength(1);
  });

  it("refuses a job that is not active, and names the status it is in", async () => {
    await saveJob(mkJob("done", { status: "completed" }));

    const { ok, payload } = await call("job.cancel", { jobId: "done", reason: "too late" });

    expect(ok).toBe(false);
    expect(payload.error).toBe("invalid_status");
    expect(payload.message).toContain("completed");
  });

  it("reports a job that is not there rather than claiming success", async () => {
    const { payload } = await call("job.cancel", { jobId: "ghost", reason: "stop" });

    expect(payload.error).toBe("not_found");
  });

  it("refuses without a jobId, before touching the store", async () => {
    const { ok, payload } = await call("job.cancel", { reason: "stop" });

    expect(ok).toBe(false);
    expect(payload.error).toBe("missing jobId");
  });

  // Who stopped it -----------------------------------------------------
  //
  // The stop a worker receives names whoever cancelled the job, and the worker
  // reads that line before it puts its tools down. `job_cancel` the tool has a
  // session key and names it. `job.cancel` behind Stop on the job page has no
  // session at all -- the job page is not a chat -- and the first cut passed
  // none, so the one cancellation that is unambiguously a person's arrived at
  // the worker as "cancelled by unknown session".

  it("names the operator, and the client Stop was pressed in, to the worker", async () => {
    await seedLiveJob("who-stopped");
    seedLiveWorker("who-stopped", "agent:worker:subagent:job-who-stopped-1");

    await call(
      "job.cancel",
      { jobId: "who-stopped", reason: "operator pressed Stop" },
      connectedClient("player-one-control-ui"),
    );

    const stop = workerStopText("agent:worker:subagent:job-who-stopped-1");
    // The client id, not the client's `displayName`: the id is a closed set the
    // connect schema validates, and this string is read by an agent mid-turn.
    // A free-text display name is caller-chosen prose going into a prompt.
    expect(stop).toContain("has been cancelled by the operator (player-one-control-ui).");
    expect(stop).not.toContain("unknown session");
  });

  it("names the operator even when the call carries no connected client", async () => {
    await seedLiveJob("no-client");
    seedLiveWorker("no-client", "agent:worker:subagent:job-no-client-1");

    // An in-process caller has no connect frame to read. It is still not an
    // unknown session: only an operator-role call reaches this method at all.
    await call("job.cancel", { jobId: "no-client", reason: "operator pressed Stop" });

    const stop = workerStopText("agent:worker:subagent:job-no-client-1");
    expect(stop).toContain("has been cancelled by the operator.");
    expect(stop).not.toContain("unknown session");
  });

  it("control: a tool-initiated cancel still names the calling session", async () => {
    await seedLiveJob("tool-stopped");
    seedLiveWorker("tool-stopped", "agent:worker:subagent:job-tool-stopped-1");
    const toolDeliver = vi.fn().mockResolvedValue({ deliveryId: "d-2", status: "queued" });
    const coordinator = "agent:coordinator:subagent:job-tool-stopped-6de76450";

    await createJobCancelTool(coordinator, undefined, toolDeliver as never).execute("1", {
      jobId: "tool-stopped",
      reason: "the coordinator gave up",
    });

    const stop = String(
      toolDeliver.mock.calls
        .map(([params]) => params)
        .find((params) => params?.sessionKey === "agent:worker:subagent:job-tool-stopped-1")?.input?.text ?? "",
    );
    expect(stop).toContain(`has been cancelled by ${coordinator}.`);
    expect(stop).not.toContain("the operator");
  });

  it("refuses for the same reason, in the same words, as the job_cancel tool", async () => {
    await saveJob(mkJob("shared-cancel", { status: "completed" }));

    const viaRpc = await call("job.cancel", { jobId: "shared-cancel", reason: "too late" });
    const viaTool = toolPayload(
      (await createJobCancelTool().execute("1", { jobId: "shared-cancel", reason: "too late" })) as never,
    );

    expect(viaTool.error).toBe(viaRpc.payload.error);
    expect(viaTool.message).toBe(viaRpc.payload.message);
  });
});

describe("job.resume", () => {
  it("revives the cancelled work and re-arms the job", async () => {
    await seedLiveJob("pickup");
    await call("job.cancel", { jobId: "pickup", reason: "stop for now" });

    const { ok, payload } = await call("job.resume", { jobId: "pickup", reason: "carry on" });

    expect(ok).toBe(true);
    expect(payload.ok).toBe(true);
    expect(payload.status).toBe("active");
    expect(payload.needsResume).toBe(true);
    expect(payload.revived).toMatchObject({ fromStatus: "cancelled", runs: 1, tasks: 1 });

    expect((await getJob("pickup"))?.status).toBe("active");
    expect((await listRuns("pickup"))[0].status).toBe("active");
    expect((await listTasks("pickup"))[0].status).toBe("pending");
  });

  it("refuses a job awaiting an operator answer, and points at the answer path", async () => {
    await saveJob(
      mkJob("blocked", {
        orchestrator: {
          pendingReview: {
            summary: "which database?",
            questions: ["Postgres or SQLite?"],
            requestedAt: new Date().toISOString(),
          },
        },
      }),
    );

    const { ok, payload } = await call("job.resume", { jobId: "blocked", reason: "carry on" });

    expect(ok).toBe(false);
    // A pending review is a live question waiting on a person, not a paused
    // job: resuming past it would lose the operator's answer path.
    expect(payload.error).toBe("pending_review");
    expect(payload.message).toContain("job_provide_input");
    // And the refusal has to leave the block standing.
    expect((await getJob("blocked"))?.orchestrator?.pendingReview?.summary).toBe("which database?");
    expect((await getJob("blocked"))?.status).toBe("active");
  });

  it("reports a job that is not there rather than claiming success", async () => {
    const { payload } = await call("job.resume", { jobId: "ghost", reason: "carry on" });

    expect(payload.error).toBe("not_found");
  });

  it("refuses without a jobId, before touching the store", async () => {
    const { ok, payload } = await call("job.resume", { reason: "carry on" });

    expect(ok).toBe(false);
    expect(payload.error).toBe("missing jobId");
  });

  it("refuses a pending review for the same reason, in the same words, as the job_resume tool", async () => {
    await saveJob(
      mkJob("shared-resume", {
        orchestrator: {
          pendingReview: {
            summary: "which database?",
            questions: ["Postgres?"],
            requestedAt: new Date().toISOString(),
          },
        },
      }),
    );

    const viaRpc = await call("job.resume", { jobId: "shared-resume", reason: "carry on" });
    const viaTool = toolPayload(
      (await createJobResumeTool().execute("1", { jobId: "shared-resume", reason: "carry on" })) as never,
    );

    expect(viaTool.error).toBe(viaRpc.payload.error);
    expect(viaTool.message).toBe(viaRpc.payload.message);
  });
});
