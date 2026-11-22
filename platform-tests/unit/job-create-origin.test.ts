import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { setSessionProjectId } from "player-one/plugin-sdk/projects";
import { createProvisionedProject } from "../../runtime/src/projects/setup.js";
import { listJobs } from "../../runtime/src/jobs/store/jobs.js";
import { createJobCreateTool } from "../../runtime/src/agents/tools/jobs/job-create.js";

/**
 * A job carries the origin of the turn that created it on its record
 * (`runtime/src/sessions/message-origin.ts`), so when that turn was outside,
 * its coordinator and every worker are judged as outside whoever runs the job
 * later; the coordinator this call starts is handed the creating turn as well.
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
  directory = mkdtempSync(join(tmpdir(), "job-create-origin-"));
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

async function createFrom(callerDeviceTurn: Record<string, unknown>) {
  const testing = await createProvisionedProject({ name: "Testing" });
  const callerSessionKey = "agent:main:whatsapp:group:123";
  setSessionProjectId(callerSessionKey, testing.project.id);
  const startCoordinator = startCoordinatorStub();
  await createJobCreateTool(
    "main",
    callerSessionKey,
    2,
    callerSessionKey,
    startCoordinator,
    undefined,
    undefined,
    callerDeviceTurn,
  ).execute("tool", {
    title: "Run It On The PC",
    description: "Do the work on the operator's computer.",
  });
  const [job] = await listJobs();
  return { job, startCoordinator };
}

describe("job_create and the origin of the turn that creates the job", () => {
  it("records a contact's turn's origin on the job, and hands its coordinator the creating turn", async () => {
    const turn = {
      sessionKey: "agent:main:whatsapp:group:123",
      origin: { origin: "contact" as const, passedOn: false },
    };
    const { job, startCoordinator } = await createFrom(turn);
    expect(job.origin).toBe("contact");
    expect(startCoordinator).toHaveBeenCalledWith(expect.objectContaining({ requesterDeviceTurn: turn }));
  });

  it("records the operator's turn's origin on a job the operator's turn creates", async () => {
    const { job } = await createFrom({
      sessionKey: "agent:main:whatsapp:group:123",
      origin: { origin: "operator", passedOn: false },
    });
    expect(job.origin).toBe("operator");
  });

  // The orchestrator's follow-up to the review of lane G (eddd3a0a5b): the job keeps the creating turn's scheduled
  // jobs too, so its coordinator and workers carry them whoever runs the job later.
  it("records the scheduled jobs of a scheduled turn that creates the job", async () => {
    const { job } = await createFrom({
      sessionKey: "agent:main:whatsapp:group:123",
      origin: { origin: "operator", passedOn: false, scheduledJobs: ["job-w"] },
    });
    expect(job).toMatchObject({ origin: "operator", scheduledJobs: ["job-w"] });
  });

  it("records no scheduled jobs on a job a turn with none creates", async () => {
    const { job } = await createFrom({
      sessionKey: "agent:main:whatsapp:group:123",
      origin: { origin: "operator", passedOn: false },
    });
    expect(job).not.toHaveProperty("scheduledJobs");
  });

  it("records no origin on a job a turn with no origin creates", async () => {
    const { job } = await createFrom({ sessionKey: "agent:main:whatsapp:group:123", runId: "run-nobody-holds" });
    expect(job.origin).toBeUndefined();
  });
});
