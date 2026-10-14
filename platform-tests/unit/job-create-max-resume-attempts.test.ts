import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { setSessionProjectId } from "player-one/plugin-sdk/projects";
import { createProvisionedProject } from "../../runtime/src/projects/setup.js";
import { listJobs } from "../../runtime/src/jobs/store/jobs.js";
import { resumeBudgetExhausted } from "../../runtime/src/jobs/model/safety.js";
import { createJobCreateTool, resolveMaxResumeAttemptsInput } from "../../runtime/src/agents/tools/jobs/job-create.js";

/**
 * `team.config.maxResumeAttempts` is the per-job resume cap the orchestrator
 * enforces (jobs/model/safety.ts, "including 0 = never auto-resume"). Until
 * 0.3.231 nothing wrote it: job_create dropped it and no RPC updates a job's
 * team config, so the cap was always the platform default and the documented
 * cap-0 behaviour was unreachable from any tenant (0.3.230 delta read on mai,
 * abnormality 1). job_create now takes it, validated 0..10, before any write.
 */

let directory: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-create-resume-cap-"));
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

async function createWithConfig(config: Record<string, unknown> | undefined): Promise<Record<string, any>> {
  const testing = await createProvisionedProject({ name: "Testing" });
  const callerSessionKey = "agent:main:aa:testing-chat";
  setSessionProjectId(callerSessionKey, testing.project.id);
  const tool = createJobCreateTool("main", callerSessionKey, 2, callerSessionKey);
  const result = (await tool.execute("tool", {
    title: "Resume Cap Probe",
    description: "A one-task job whose resume cap is set at creation.",
    autoRun: false,
    ...(config ? { config } : {}),
  })) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, any>;
}

describe("job_create config.maxResumeAttempts", () => {
  it.each([0, 3, 10])("stores %d on the job's team config, where the orchestrator reads it", async (cap) => {
    const created = await createWithConfig({ maxResumeAttempts: cap });

    expect(created.error).toBeUndefined();
    const [stored] = await listJobs();
    expect(stored.team.config.maxResumeAttempts).toBe(cap);
    // The safety helper sees the cap: with 0, a job that has never resumed is
    // already out of budget, which is what "never auto-resume" means.
    expect(resumeBudgetExhausted(stored, 3)).toBe(cap === 0);
  });

  it("leaves the cap unset when omitted, so the platform default applies", async () => {
    const created = await createWithConfig({ planApproval: false });

    expect(created.error).toBeUndefined();
    const [stored] = await listJobs();
    expect(stored.team.config.maxResumeAttempts).toBeUndefined();
    expect(resumeBudgetExhausted(stored, 3)).toBe(false);
  });

  it.each([
    ["above the ceiling", 11],
    ["negative", -1],
    ["fractional", 2.5],
    ["a string", "3"],
    ["not a number", true],
  ])("refuses a cap that is %s before writing anything", async (_label, cap) => {
    const created = await createWithConfig({ maxResumeAttempts: cap });

    expect(created.error).toBe("invalid_max_resume_attempts");
    expect(created.message).toMatch(/integer from 0 to 10/);
    expect(created.message).toMatch(/No job was created/);
    expect(await listJobs()).toHaveLength(0);
  });

  it("validates the shape at its boundary", () => {
    expect(resolveMaxResumeAttemptsInput(undefined)).toEqual({});
    expect(resolveMaxResumeAttemptsInput(null)).toEqual({});
    expect(resolveMaxResumeAttemptsInput(0)).toEqual({ value: 0 });
    expect(resolveMaxResumeAttemptsInput(10)).toEqual({ value: 10 });
    expect(resolveMaxResumeAttemptsInput(11).error).toMatch(/0 to 10/);
    expect(resolveMaxResumeAttemptsInput(Number.NaN).error).toBeTruthy();
    expect(resolveMaxResumeAttemptsInput("0").error).toBeTruthy();
  });
});
