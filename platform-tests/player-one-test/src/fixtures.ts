/**
 * Test data factories -- create jobs, runs, and tasks via
 * direct tool invocation (no LLM needed).
 */

import type { GatewayTestClient } from "./gateway-client.js";
import type { JobCreateInput, RunCreateInput, TaskAddInput } from "./types.js";

let testCounter = 0;

function testStamp(): string {
  testCounter++;
  return `test-${Date.now()}-${testCounter}`;
}

/** Create a test job with sensible defaults. */
export async function createTestJob(
  client: GatewayTestClient,
  overrides: Partial<JobCreateInput> = {},
): Promise<{ id: string; title: string; [key: string]: unknown }> {
  const stamp = testStamp();
  const input: JobCreateInput = {
    title: overrides.title ?? `Test Job ${stamp}`,
    description: overrides.description ?? `Automated test job created at ${new Date().toISOString()}`,
    members: overrides.members ?? [
      { agentId: "builder", role: "implementer", capabilities: ["coding"] },
    ],
    config: overrides.config ?? { planApproval: false },
    autoRun: false,
    ...overrides,
  };

  const result = await client.invokeTool<{ id: string; title: string; error?: string; message?: string }>("job_create", input);
  if (result.error || !result.id) {
    throw new Error(`job_create failed: ${JSON.stringify(result)}`);
  }
  return result;
}

/** Create a run within a job. */
export async function createTestRun(
  client: GatewayTestClient,
  jobId: string,
  overrides: Partial<Omit<RunCreateInput, "jobId">> = {},
): Promise<{ runId: string; [key: string]: unknown }> {
  const input = {
    jobId,
    instruction: overrides.instruction ?? `Test run ${testStamp()}`,
    order: overrides.order ?? 0,
    dependsOn: overrides.dependsOn,
  };

  const result = await client.invokeTool<{ runId: string }>("run_create", input);
  return result;
}

/** Add a task to a run. */
export async function addTestTask(
  client: GatewayTestClient,
  jobId: string,
  runId: string,
  overrides: Partial<Omit<TaskAddInput, "jobId" | "runId">> = {},
): Promise<{ id: string; [key: string]: unknown }> {
  const input = {
    jobId,
    runId,
    title: overrides.title ?? `Test task ${testStamp()}`,
    description: overrides.description ?? "Automated test task",
    dependsOn: overrides.dependsOn,
  };

  const result = await client.invokeTool<{ id: string }>("task_add", input);
  return result;
}

/** Save a plan to the job's workspace as plan.md. */
export async function saveTestPlan(
  client: GatewayTestClient,
  jobId: string,
  plan = "# Test Plan\n\n1. Step one\n2. Step two",
): Promise<void> {
  const { workspaceId, planPath } = await getJobWorkspaceRef(client, jobId);
  await client.invokeTool("workspace_write_file", {
    workspaceId,
    path: planPath,
    content: plan,
  });
}

/** Read plan.md from the job's workspace. Returns null if not found. */
export async function getTestPlan(
  client: GatewayTestClient,
  jobId: string,
): Promise<{ plan: string | null; planUpdatedAt?: string }> {
  const { workspaceId, planPath } = await getJobWorkspaceRef(client, jobId);
  try {
    const result = await client.invokeTool<{
      content: string;
      encoding: string;
    }>("workspace_read_file", { workspaceId, path: planPath });
    return { plan: result.content };
  } catch {
    return { plan: null };
  }
}

/**
 * Get the primary workspace reference for a job: the workspaceId AND the
 * relative path to plan.md inside that workspace. Post the basePath
 * refactor jobs no longer have their own per-job workspace; they live as
 * a subdirectory of the default workspace (path = `jobs/YYYY/MMM/<slug>`).
 * plan.md must be written/read at `<path>/plan.md` to match
 * `readPlanFile` in runtime/src/jobs/model/coordination-context.ts.
 */
async function getJobWorkspaceRef(
  client: GatewayTestClient,
  jobId: string,
): Promise<{ workspaceId: string; planPath: string }> {
  const result = await client.invokeTool<{
    job: { workspaces: Array<{ workspaceId?: string; path?: string }> };
  }>("job_status", { jobId });
  const ws = result.job?.workspaces?.[0];
  const workspaceId = ws?.workspaceId;
  if (!workspaceId) throw new Error(`Job ${jobId} has no workspace`);
  const basePath = (ws?.path ?? "").replace(/^\/+|\/+$/g, "");
  const planPath = basePath ? `${basePath}/plan.md` : "plan.md";
  return { workspaceId, planPath };
}

/** Complete a run. */
export async function completeTestRun(
  client: GatewayTestClient,
  jobId: string,
  runId: string,
  summary = "Test run completed",
): Promise<void> {
  await client.invokeTool("run_complete", { jobId, runId, summary });
}

/** Claim a task. */
export async function claimTestTask(
  client: GatewayTestClient,
  jobId: string,
  taskId: string,
  agentId = "builder",
): Promise<void> {
  await client.invokeTool("task_claim", { jobId, taskId, agentId });
}

/** Complete a task. */
export async function completeTestTask(
  client: GatewayTestClient,
  jobId: string,
  taskId: string,
  result = "Task completed successfully",
): Promise<void> {
  await client.invokeTool("task_complete", { jobId, taskId, result });
}

/** Delete a test job (cleanup). */
export async function cleanupJob(
  client: GatewayTestClient,
  jobId: string,
): Promise<void> {
  try {
    // `reason` is required since #642 -- the operator-facing delete asks for one
    // so the deletion can be audited later, and that applies to the harness too.
    await client.request("job.delete", { jobId, reason: "test cleanup (player-one-test fixture)" });
  } catch {
    // Best-effort cleanup -- job might already be gone
  }
}
