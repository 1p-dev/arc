/**
 * Stop and Resume on the job page, as gateway methods.
 *
 * The job page (ui commit 5ebb96833) offers Stop, Resume and Close, and calls
 * `job.cancel`, `job.resume` and `job.close` for them. Only `job.close`
 * existed: cancel and resume were agent tools and nothing else, so two of the
 * three buttons reported the gateway's "unknown method" back to the operator.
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
import * as path from "node:path";

import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../easy-db/orchestration-store.js";
import { createJobCancelTool } from "../agents/tools/jobs/job-cancel.js";
import { createJobResumeTool } from "../agents/tools/jobs/job-resume.js";
import { registerJobRpcs } from "./rpc-job.js";
import { getJob, saveJob } from "./store/jobs.js";
import { listRuns, saveRuns } from "./store/runs.js";
import { listTasks, saveTasks } from "./store/tasks.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, mkTask } from "./store/store-test-support.js";

let directory: string | undefined;
let handlers: Map<string, (ctx: any) => unknown>;

async function call(method: string, params: Record<string, unknown>) {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`${method} is not registered`);
  let response: { ok: boolean; payload?: any } | undefined;
  await handler({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  });
  if (!response) throw new Error(`${method} did not respond`);
  return response;
}

/** An active job with one active run and one claimed task on it. */
async function seedLiveJob(jobId: string) {
  await saveJob(mkJob(jobId));
  await saveRuns(jobId, [mkRun("run-1", jobId, { status: "active" })]);
  await saveTasks(jobId, [mkTask("task-1", jobId, { status: "claimed" })]);
}

/** Parse the JSON envelope an agent tool returns. */
function toolPayload(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  directory = makeTempStoreDir("rpc-job-cancel-resume");
  setDbPathForTests(path.join(directory, "orchestration.db"));
  handlers = new Map();
  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: (ctx: any) => unknown) => handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: {
      sessionInput: { deliver: vi.fn(async () => ({ deliveryId: "d-1", status: "queued" })) },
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
          pendingReview: { summary: "which database?", questions: ["Postgres?"], requestedAt: new Date().toISOString() },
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
