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
 * A job a turn that may not reach the operator's paired devices creates carries
 * that mark on its record, so its coordinator and every worker are refused them
 * whoever runs the job later; the coordinator this call starts is handed the
 * creating turn as well (`runtime/src/agents/tools/policy/operator-devices.ts`).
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
  directory = mkdtempSync(join(tmpdir(), "job-create-device-mark-"));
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

describe("job_create and the operator's paired devices", () => {
  it("marks a job a channel stranger's turn creates, and hands its coordinator the creating turn", async () => {
    const turn = {
      sessionKey: "agent:main:whatsapp:group:123",
      messageChannel: "whatsapp",
      senderIsOwner: false,
    };
    const { job, startCoordinator } = await createFrom(turn);
    expect(job.operatorDeviceDenial).toBe("channel-stranger");
    expect(startCoordinator).toHaveBeenCalledWith(
      expect.objectContaining({ requesterDeviceTurn: turn }),
    );
  });

  it("leaves a job the operator's own turn creates unmarked", async () => {
    const { job } = await createFrom({
      sessionKey: "agent:main:whatsapp:group:123",
      messageChannel: "whatsapp",
      senderIsOwner: true,
    });
    expect(job.operatorDeviceDenial).toBeUndefined();
  });
});
