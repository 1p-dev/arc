/**
 * Deleting a job says what it did with the job's directory.
 *
 * `job_delete` cleared the rows and never touched the filesystem, so every
 * deleted job left its workers' output behind — invisible to anything that
 * reasons about jobs, because the job is gone. Five directories survived a
 * five-job teardown during the 0.3.175 shakedown and were removed by hand. An
 * operator deleting a job to reclaim space reclaimed none of it, and was not
 * told.
 *
 * Deleting the files outright would be the wrong default: they are the workers'
 * output and nothing else holds a copy. So the rule is remove it when it is
 * empty, and otherwise keep it and name it — which is what the silent version
 * never did.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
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

async function deleteJobs(...jobIds: string[]) {
  const result = await createJobDeleteTool().execute("delete", {
    jobIds,
    confirm: true,
    reason: "test cleanup",
  });
  return JSON.parse(String(result.content[0].text)) as Record<string, any>;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "job-delete-workspace-"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("job_delete and the job's directory", () => {
  it("keeps a directory that still holds the workers' output, and names it", async () => {
    const workspace = path.join(directory, "ws-full");
    const jobDir = path.join(workspace, BASE);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, "alpha.txt"), "alpha", "utf8");
    await saveJob(makeJob("job-full", workspace));

    const body = await deleteJobs("job-full");

    expect(body.summary).toMatchObject({ deleted: 1 });
    expect(body.results[0].workspaces).toEqual([
      { path: jobDir, state: "kept", reason: "not empty" },
    ]);
    // The output is still there — the whole point.
    expect(fs.existsSync(path.join(jobDir, "alpha.txt"))).toBe(true);
  });

  it("removes an empty directory, because there is nothing to lose", async () => {
    const workspace = path.join(directory, "ws-empty");
    const jobDir = path.join(workspace, BASE);
    fs.mkdirSync(jobDir, { recursive: true });
    await saveJob(makeJob("job-empty", workspace));

    const body = await deleteJobs("job-empty");

    expect(body.results[0].workspaces).toEqual([{ path: jobDir, state: "removed" }]);
    expect(fs.existsSync(jobDir)).toBe(false);
  });

  it("reports a directory that was never created rather than inventing a failure", async () => {
    const workspace = path.join(directory, "ws-absent");
    fs.mkdirSync(workspace, { recursive: true });
    await saveJob(makeJob("job-absent", workspace));

    const body = await deleteJobs("job-absent");

    expect(body.results[0].workspaces).toEqual([
      { path: path.join(workspace, BASE), state: "absent" },
    ]);
  });

  it("says nothing about workspaces for a job that had none", async () => {
    await saveJob(makeJob("job-none", null));

    const body = await deleteJobs("job-none");

    expect(body.results[0].status).toBe("deleted");
    expect(body.results[0]).not.toHaveProperty("workspaces");
  });
});
