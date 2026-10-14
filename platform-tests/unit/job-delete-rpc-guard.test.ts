/**
 * The operator-facing delete refuses a live job, and says which run to cancel.
 *
 * `job.delete` -- the RPC behind Delete Job in the UI -- was four lines: check
 * `jobId`, call `deleteJob`, respond. It carried none of the guards the
 * `job_delete` tool has, so it deleted a job **with a live run**, silently, and
 * returned a bare boolean (#642).
 *
 * The pair is worth stating because the same round shipped both halves of the
 * lesson. What a delete must ALWAYS do -- clear the rows, settle the directory
 * -- belongs beside the rows, in `deleteJob`, where a third caller cannot miss
 * it; that is what #635 did and it held on both routes without anyone checking.
 * What remains here is POLICY about who may delete what, and policy has to
 * agree between callers rather than exist in one of them.
 *
 * The refusal names the run rather than saying "the job is active", because
 * "active" sends an operator looking and a run id tells them what to cancel.
 * #637 made cancel safe to reach for.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { registerJobRpcs } from "../../runtime/src/jobs/rpc-job.js";
import type { Job, Run } from "../../runtime/src/orchestration/types.js";

const BASE = "jobs/2026/Aug/probe";

let directory: string;
let handlers: Map<string, (ctx: any) => unknown>;

function makeJob(id: string, status: Job["status"], workspaceUri: string | null): Job {
  return {
    id,
    title: `Probe ${id}`,
    description: "…",
    status,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaces: workspaceUri
      ? [{ provider: "local", uri: workspaceUri, path: BASE, workspaceId: "ws-1" }]
      : [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
  } as Job;
}

function makeRun(jobId: string, id: string, status: Run["status"]): Run {
  return {
    id,
    jobId,
    instruction: "Do the work.",
    createdAt: new Date().toISOString(),
    status,
    tasks: [],
    dependsOn: [],
    order: 0,
  } as Run;
}

async function call(method: string, params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: any } | undefined;
  await handlers.get(method)?.({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  });
  if (!response) throw new Error(`${method} did not respond`);
  return response;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "job-delete-rpc-guard-"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
  handlers = new Map();
  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: (ctx: any) => unknown) =>
      handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("job.delete refuses a live job", () => {
  it("refuses an active job and NAMES the run to cancel", async () => {
    await saveJob(makeJob("live", "active", null));
    await saveRuns("live", [makeRun("live", "run-a", "active"), makeRun("live", "run-b", "done")]);

    const { payload } = await call("job.delete", { jobId: "live", reason: "tidying up" });

    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("job_active");
    expect(payload.activeRuns).toEqual(["run-a"]);
    // The run id is the actionable part -- "the job is active" sends an
    // operator looking; this tells them what to cancel.
    expect(payload.message).toContain("run-a");
    expect(payload.message).not.toContain("run-b");
  });

  it("leaves the job entirely alone when it refuses", async () => {
    const workspace = path.join(directory, "ws");
    const jobDir = path.join(workspace, BASE);
    fs.mkdirSync(jobDir, { recursive: true });
    await saveJob(makeJob("live2", "active", workspace));
    await saveRuns("live2", [makeRun("live2", "run-x", "active")]);

    await call("job.delete", { jobId: "live2", reason: "tidying up" });

    // Not deleted, and the directory untouched -- a refusal must not be a
    // partial delete.
    const { payload } = await call("job.list", {});
    expect(JSON.stringify(payload)).toContain("live2");
    expect(fs.existsSync(jobDir)).toBe(true);
  });

  it("requires a reason, and refuses before reading anything", async () => {
    await saveJob(makeJob("terminal", "completed", null));

    const { payload } = await call("job.delete", { jobId: "terminal" });

    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("reason_required");
    expect(payload.message).toContain("Nothing was deleted.");
  });

  it("refuses a blank reason as firmly as a missing one", async () => {
    await saveJob(makeJob("terminal2", "completed", null));

    const { payload } = await call("job.delete", { jobId: "terminal2", reason: "   " });

    expect(payload.error).toBe("reason_required");
  });

  it("deletes a terminal job and names what happened to its directory", async () => {
    const workspace = path.join(directory, "ws-done");
    const jobDir = path.join(workspace, BASE);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, "alpha.txt"), "alpha", "utf8");
    await saveJob(makeJob("done", "completed", workspace));

    const { payload } = await call("job.delete", { jobId: "done", reason: "test cleanup" });

    expect(payload.ok).toBe(true);
    expect(payload.deleted).toBe(true);
    // The settle rides along from the shared layer, and the output survives.
    expect(payload.workspaces).toEqual([{ path: jobDir, state: "kept", reason: "not empty" }]);
    expect(fs.readFileSync(path.join(jobDir, "alpha.txt"), "utf8")).toBe("alpha");
  });

  it("reports a job that is not there rather than claiming success", async () => {
    const { payload } = await call("job.delete", { jobId: "ghost", reason: "test" });

    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("not_found");
  });

  it("still refuses without a jobId", async () => {
    const { payload } = await call("job.delete", { reason: "test" });

    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("invalid");
  });
});
