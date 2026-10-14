import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  getSessionProjectId,
  listProjectsForEntity,
  setSessionProjectId,
} from "player-one/plugin-sdk/projects";
import { createProvisionedProject } from "../../runtime/src/projects/setup.js";
import { listJobs } from "../../runtime/src/jobs/store/jobs.js";
import { createJobCreateTool } from "../../runtime/src/agents/tools/jobs/job-create.js";

/**
 * A job belongs to the Project of the chat that created it, and nothing in the
 * arguments can send it elsewhere (#629).
 *
 * `job_create` used to accept a `project_id`, and a job created into another
 * Project only half-worked. The workers were scoped to the job's Project and
 * wrote to its Workspace fine, but the coordinator is spawned as a child of the
 * CALLING session and inherits the CALLER's Project
 * (`inheritSessionProjectId`, `runtime/src/agents/subagent-spawn.ts`), so
 * every coordinator-side read of the job's own Workspace came back
 * `workspace_in_another_project`. The coordinator could not verify what its
 * workers had produced and closed the job on their word alone.
 *
 * The invariant that closes it, and the one the last test here states directly:
 * the Project that owns the job is the Project of the session named as the
 * coordinator's requester.
 */

let directory: string;
let previousWorkspaceBase: string | undefined;

function startCoordinatorStub() {
  return vi.fn(async (params: { sessionKey?: string; requesterSessionKey: string }) => ({
    runId: "coordinator-run",
    childSessionKey: params.sessionKey!,
  }));
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-create-project-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

describe("job_create Project inheritance", () => {
  it("creates the job in the calling chat's Project and starts its coordinator from that session", async () => {
    const testing = await createProvisionedProject({ name: "Testing" });
    const callerSessionKey = "agent:main:aa:testing-chat";
    setSessionProjectId(callerSessionKey, testing.project.id);
    const startCoordinator = startCoordinatorStub();

    await createJobCreateTool(
      "main",
      callerSessionKey,
      2,
      callerSessionKey,
      startCoordinator,
    ).execute("tool", {
      title: "Land In Testing",
      description: "Do the work in the Testing project.",
    });

    const [job] = await listJobs();
    expect(listProjectsForEntity("job", job.id).map((project) => project.id)).toEqual([
      testing.project.id,
    ]);
    expect(job.workspaces[0]).toMatchObject({
      workspaceId: testing.defaultWorkspace.id,
      uri: testing.defaultWorkspace.localPath,
    });
    // The coordinator inherits the requester's Project, so naming the calling
    // session here is what puts the coordinator in the job's own Project.
    expect(startCoordinator).toHaveBeenCalledWith(
      expect.objectContaining({ requesterSessionKey: callerSessionKey }),
    );
  });

  it("ignores a project_id in the arguments instead of placing the job elsewhere", async () => {
    const testing = await createProvisionedProject({ name: "Testing" });
    const elsewhere = await createProvisionedProject({ name: "Elsewhere" });
    const callerSessionKey = "agent:main:aa:testing-chat";
    setSessionProjectId(callerSessionKey, testing.project.id);

    await createJobCreateTool(
      "main",
      callerSessionKey,
      2,
      callerSessionKey,
      startCoordinatorStub(),
    ).execute("tool", {
      title: "Stay Where You Started",
      description: "A stray project_id must not move this job.",
      project_id: elsewhere.project.id,
    });

    const [job] = await listJobs();
    const owning = listProjectsForEntity("job", job.id).map((project) => project.id);
    expect(owning).toEqual([testing.project.id]);
    expect(owning).not.toContain(elsewhere.project.id);
    expect(job.workspaces[0].workspaceId).toBe(testing.defaultWorkspace.id);
  });

  it("owns the job in the same Project as the session its coordinator is requested from", async () => {
    const testing = await createProvisionedProject({ name: "Testing" });
    await createProvisionedProject({ name: "Default-ish" });
    const callerSessionKey = "agent:main:aa:testing-chat";
    setSessionProjectId(callerSessionKey, testing.project.id);
    const startCoordinator = startCoordinatorStub();

    await createJobCreateTool(
      "main",
      callerSessionKey,
      2,
      callerSessionKey,
      startCoordinator,
    ).execute("tool", {
      title: "Coordinator Reads Its Own Workspace",
      description: "The coordinator must be able to read the job's Workspace.",
      // Whatever a caller passes, the two Projects below must still match.
      project_id: "Default-ish",
    });

    const [job] = await listJobs();
    const requesterSessionKey = startCoordinator.mock.calls[0][0].requesterSessionKey;
    expect(listProjectsForEntity("job", job.id).map((project) => project.id)).toEqual([
      getSessionProjectId(requesterSessionKey),
    ]);
  });
});
