import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "project-change-notice" })),
}));

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: mocks.appendSystemEntry,
}));

vi.mock("player-one/plugin-sdk/config-runtime", () => ({
  SessionStore: {
    mutate: vi.fn(async () => undefined),
  },
}));

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createProject,
  getSessionProjectId,
  linkEntity,
  setSessionProjectId,
} from "player-one/plugin-sdk/projects";
import { insertRun } from "../../runtime/src/jobs/store/runs.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { createProjectCurrentTool } from "../../runtime/src/agents/tools/project-current.js";
import type { Job, Run } from "../../runtime/src/orchestration/types.js";
import { recordWorkerSpawn } from "../../runtime/src/jobs/store/worker-ledger.js";

let directory: string;

function toolBody(result: Awaited<ReturnType<ReturnType<typeof createProjectCurrentTool>["execute"]>>) {
  return JSON.parse(String(result.content[0]?.text)) as Record<string, unknown>;
}

async function createBoundCoordinator(
  sessionKey: string,
  projectId: string,
): Promise<{ jobId: string; runId: string }> {
  const jobId = "11111111-1111-4111-8111-111111111111";
  const runId = "22222222-2222-4222-8222-222222222222";
  const now = new Date().toISOString();
  const job: Job = {
    id: jobId,
    title: "Pinned Project job",
    description: "Keep every job session in the job's Project.",
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members: [],
      config: { planApproval: false },
    },
    runs: [runId],
  };
  const run: Run = {
    id: runId,
    jobId,
    instruction: job.description,
    createdAt: now,
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: sessionKey,
  };
  await saveJob(job);
  await insertRun(run);
  linkEntity("job", jobId, projectId);
  return { jobId, runId };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-current-job-binding-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  mocks.appendSystemEntry.mockClear();
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("project_current job binding", () => {
  it("refuses to move a coordinator session away from its job Project", async () => {
    const home = createProject({ name: "Home" });
    const testing = createProject({ name: "Testing" });
    const sessionKey = "agent:coordinator:subagent:job-pinned";
    await createBoundCoordinator(sessionKey, home.id);
    setSessionProjectId(sessionKey, home.id);

    const result = await createProjectCurrentTool(sessionKey).execute("tool", {
      project: testing.id,
    });

    expect(result.isError).toBe(true);
    expect(toolBody(result)).toMatchObject({
      ok: false,
      error: expect.stringContaining("job_session_project_immutable"),
    });
    expect(getSessionProjectId(sessionKey)).toBe(home.id);
    expect(mocks.appendSystemEntry).not.toHaveBeenCalled();
  });

  it("allows a displaced coordinator session to return to its job Project", async () => {
    const home = createProject({ name: "Home" });
    const testing = createProject({ name: "Testing" });
    const sessionKey = "agent:coordinator:subagent:job-repair";
    await createBoundCoordinator(sessionKey, home.id);
    setSessionProjectId(sessionKey, testing.id);

    const result = await createProjectCurrentTool(sessionKey).execute("tool", {
      project: home.id,
    });

    expect(result.isError).toBeUndefined();
    expect(toolBody(result)).toMatchObject({
      sessionKey,
      project: { id: home.id, name: "Home" },
    });
    expect(getSessionProjectId(sessionKey)).toBe(home.id);
  });

  it("refuses to move a worker session away from its job Project", async () => {
    const home = createProject({ name: "Home" });
    const testing = createProject({ name: "Testing" });
    const coordinatorSessionKey = "agent:coordinator:subagent:job-worker-parent";
    const workerSessionKey = "agent:general:subagent:job-worker";
    const { jobId, runId } = await createBoundCoordinator(coordinatorSessionKey, home.id);
    recordWorkerSpawn({
      jobId,
      runId,
      taskId: "33333333-3333-4333-8333-333333333333",
      agentId: "general",
      workerSessionKey,
      coordinatorSessionKey,
    });
    setSessionProjectId(workerSessionKey, home.id);

    const result = await createProjectCurrentTool(workerSessionKey).execute("tool", {
      project: testing.id,
    });

    expect(result.isError).toBe(true);
    expect(getSessionProjectId(workerSessionKey)).toBe(home.id);
  });

  it("continues to allow ordinary chats to switch Projects", async () => {
    const home = createProject({ name: "Home" });
    const testing = createProject({ name: "Testing" });
    const sessionKey = "agent:main:aa:ordinary-chat";
    setSessionProjectId(sessionKey, home.id);

    const result = await createProjectCurrentTool(sessionKey).execute("tool", {
      project: testing.id,
    });

    expect(result.isError).toBeUndefined();
    expect(getSessionProjectId(sessionKey)).toBe(testing.id);
  });
});
