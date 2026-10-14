/**
 * `job.workspaces.update` validates the Workspace references it is handed.
 *
 * `job_create` grew this refusal (D2, 2026-08-31) because an entry carrying
 * only a `workspaceId` is not a Workspace reference: it has no `provider`, so
 * it missed the local-provider branch and was stored verbatim. The job read as
 * created and the invalidity surfaced minutes later as poll errors, a failed
 * before_prompt_build hook and flowdown_compile_context_stale, with nothing
 * pointing back at the call that caused it.
 *
 * The other writer of the same field had the identical hole. Shape is now
 * checked by the one authority, `findWorkspaceRefInputProblems`, before any
 * side effect -- so the refusal is the whole outcome.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { registerJobRpcs } from "../../runtime/src/jobs/rpc-job.js";
import type { Job } from "../../runtime/src/orchestration/types.js";

let directory: string;
let workspaceDir: string;
let handlers: Map<string, (ctx: any) => unknown>;

function makeJob(id: string): Job {
  return {
    id,
    title: `Probe ${id}`,
    description: "…",
    status: "active",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
  } as Job;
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
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "job-workspaces-update-"));
  workspaceDir = path.join(directory, "ws");
  fs.mkdirSync(workspaceDir, { recursive: true });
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

describe("job.workspaces.update refuses an invalid Workspace reference", () => {
  it("names the offending entry and writes nothing", async () => {
    await saveJob(makeJob("shape"));

    const { ok, payload } = await call("job.workspaces.update", {
      jobId: "shape",
      workspaces: [{ workspaceId: "ws-1" }],
    });

    expect(ok).toBe(false);
    expect(payload.error).toBe("workspace_ref_invalid");
    expect(payload.message).toContain("workspaces[0]");
    expect(payload.message).toContain("a Workspace id alone is not a Workspace reference");
    expect(payload.message).toContain("The job's workspaces were not changed.");
    expect(payload.problems).toHaveLength(1);

    // Nothing written. The control that this fixture CAN be written is the
    // next case, which stores a valid reference into the same job row.
    expect((await getJob("shape"))?.workspaces).toEqual([]);
  });

  it("names the index of every offending entry", async () => {
    await saveJob(makeJob("many"));

    const { payload } = await call("job.workspaces.update", {
      jobId: "many",
      workspaces: [
        { provider: "local", uri: workspaceDir },
        { workspaceId: "ws-2" },
        { provider: "gdrive" },
      ],
    });

    expect(payload.error).toBe("workspace_ref_invalid");
    expect(payload.problems.map((problem: { index: number }) => problem.index)).toEqual([1, 2]);
  });

  // CONTROL: passes with the refusal reverted, and proves the same fixture is
  // writable -- so "wrote nothing" above is an observation, not an inert row.
  it("still stores a well-formed reference", async () => {
    await saveJob(makeJob("valid"));

    const { ok } = await call("job.workspaces.update", {
      jobId: "valid",
      workspaces: [{ provider: "local", uri: workspaceDir, label: "Probe" }],
    });

    expect(ok).toBe(true);
    const stored = (await getJob("valid"))?.workspaces ?? [];
    expect(stored).toHaveLength(1);
    expect(stored[0]!.provider).toBe("local");
    expect(stored[0]!.uri).toBe(workspaceDir);
  });

  // CONTROL: the pre-existing refusals still come first and keep their names.
  it("keeps refusing a missing jobId and a non-array workspaces", async () => {
    expect((await call("job.workspaces.update", { workspaces: [] })).payload.error).toBe(
      "missing jobId",
    );
    expect(
      (await call("job.workspaces.update", { jobId: "x", workspaces: "nope" })).payload.error,
    ).toBe("invalid_workspaces");
  });
});
