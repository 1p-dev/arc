/**
 * Deleting a job settles its directory whichever route you came in by.
 *
 * #636 taught `job_delete` the tool to say what it did with the job's directory
 * -- remove it when empty, otherwise keep it and name it. The settle lived in
 * the tool, so `job.delete` the RPC never got it: it returned a bare
 * `{deleted: true}` and left the directory behind, even when empty. That is the
 * operator-facing path -- Delete Job in the UI goes through it -- so the correct
 * half served the smaller audience (#642).
 *
 * The pair is worth stating because the same round shipped both halves of it.
 * #635's ledger delete went into `deleteJob` in the registry, and held on both
 * routes without anyone checking. #636's settle went into a caller, and did not.
 * **One fix in the shared layer held; the one in a caller did not.**
 *
 * These tests drive `deleteJob` DIRECTLY -- the function the RPC calls, not the
 * tool -- so they are red on the old build for the right reason: there was no
 * `workspaces` on that return at all.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { deleteJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { createJobDeleteTool } from "../../runtime/src/agents/tools/jobs/job-delete.js";
import type { Job } from "../../runtime/src/orchestration/types.js";

const BASE = "jobs/2026/Aug/probe";

let directory: string;

function makeJob(id: string, workspaceUri: string | null): Job {
  return {
    id,
    title: `Probe ${id}`,
    description: "…",
    status: "completed",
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

/** Make a workspace whose job directory exists, optionally holding output. */
function plant(name: string, files: string[]): { workspace: string; jobDir: string } {
  const workspace = path.join(directory, name);
  const jobDir = path.join(workspace, BASE);
  fs.mkdirSync(jobDir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(jobDir, f), f, "utf8");
  return { workspace, jobDir };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "job-delete-rpc-"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the RPC route settles the directory too", () => {
  it("removes an empty directory and says so", async () => {
    const { workspace, jobDir } = plant("ws-empty", []);
    await saveJob(makeJob("rpc-empty", workspace));

    const result = await deleteJob("rpc-empty");

    expect(result.deleted).toBe(true);
    expect(result.workspaces).toEqual([{ path: jobDir, state: "removed" }]);
    expect(fs.existsSync(jobDir)).toBe(false);
  });

  it("keeps a directory that still holds the workers' output, and names it", async () => {
    const { workspace, jobDir } = plant("ws-full", ["alpha.txt"]);
    await saveJob(makeJob("rpc-full", workspace));

    const result = await deleteJob("rpc-full");

    expect(result.workspaces).toEqual([{ path: jobDir, state: "kept", reason: "not empty" }]);
    // The output survives -- the whole reason this is not a blanket delete.
    expect(fs.readFileSync(path.join(jobDir, "alpha.txt"), "utf8")).toBe("alpha.txt");
  });

  it("reports a directory that was never created rather than inventing a failure", async () => {
    const workspace = path.join(directory, "ws-absent");
    fs.mkdirSync(workspace, { recursive: true });
    await saveJob(makeJob("rpc-absent", workspace));

    const result = await deleteJob("rpc-absent");

    expect(result.workspaces).toEqual([{ path: path.join(workspace, BASE), state: "absent" }]);
  });

  it("says nothing about workspaces for a job that had none", async () => {
    await saveJob(makeJob("rpc-none", null));

    const result = await deleteJob("rpc-none");

    expect(result.deleted).toBe(true);
    expect(result).not.toHaveProperty("workspaces");
  });

  it("does not settle anything when there was no job to delete", async () => {
    const { jobDir } = plant("ws-orphan", []);

    const result = await deleteJob("no-such-job");

    expect(result).toEqual({ deleted: false });
    // A delete that deleted nothing must not touch the disk.
    expect(fs.existsSync(jobDir)).toBe(true);
  });

  it("gives BOTH routes the same state for the same situation", async () => {
    // The point of #642: the tool and the RPC are one operation, so they must
    // not disagree about what happened to the directory.
    const viaRpc = plant("ws-rpc", ["one.txt"]);
    const viaTool = plant("ws-tool", ["one.txt"]);
    await saveJob(makeJob("same-rpc", viaRpc.workspace));
    await saveJob(makeJob("same-tool", viaTool.workspace));

    const rpcResult = await deleteJob("same-rpc");
    const toolRaw = await createJobDeleteTool().execute("delete", {
      jobIds: ["same-tool"],
      confirm: true,
      reason: "test",
    });
    const toolResult = JSON.parse(String(toolRaw.content[0].text)) as Record<string, any>;

    expect(rpcResult.workspaces?.[0].state).toBe("kept");
    expect(toolResult.results[0].workspaces[0].state).toBe("kept");
    expect(rpcResult.workspaces?.[0]).toMatchObject({ state: "kept", reason: "not empty" });
    expect(toolResult.results[0].workspaces[0]).toMatchObject({ state: "kept", reason: "not empty" });
  });
});
