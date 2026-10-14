/**
 * #371 -- a recovered coordinator must DISPATCH an approved task, not re-plan it.
 *
 * Why this is an agent test and not a smoke test. The unit coverage in
 * platform-tests/unit/coordinator-approved-task-dispatch.test.ts proves the mechanics:
 * task_submit_plan refuses an approved task with a routed refusal naming
 * task_spawn_worker, and task_spawn_worker accepts the task. Every one of those
 * assertions passes by direct invocation, and would keep passing if a real
 * coordinator never read the refusal and stalled exactly as it did live.
 *
 * That is the failure this issue actually was. The live job (tenant.example.com,
 * v0.3.142) was cancelled after three resume attempts because the coordinator
 * kept reaching for the plan step on an already-approved task. The behaviour
 * under test is therefore an agent decision, which per platform-tests/README.md needs a
 * Layer 2 test: send a real recovery message and assert the tool trajectory.
 *
 * The setup below is deterministic (tools invoked directly to reach `approved`);
 * only the final turn is the agent, so a failure points at the coordinator's
 * choice rather than at fixture drift.
 *
 * KNOWN LIMIT, measured rather than assumed: this test passes against the
 * PRE-FIX build too (checked 2026-08-16 by deploying d40296a32 to mai; same
 * trajectory, `job_status -> worker_list -> task_spawn_worker`). On a clean
 * two-turn fixture the coordinator dispatches correctly either way, because the
 * live failure needed the messier conditions of a long recovery. So treat this
 * as a behavioural GUARD against future regression of the dispatch choice, not
 * as a reproduction of #371. The discriminating coverage -- the assertions that
 * do fail on a pre-fix runtime -- is in
 * platform-tests/smoke/plan-lifecycle-routing.test.ts.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  TraceCollector,
  expectToolCalled,
  cleanupJob,
  createTestJob,
} from "player-one-test";
import type { Trace } from "player-one-test";

let ctx: TestContext;
const jobIds: string[] = [];

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  for (const id of jobIds) {
    if (id) {
      try {
        await cleanupJob(ctx.client, id);
      } catch {
        /* best effort */
      }
    }
  }
  if (ctx) await teardownTestContext(ctx);
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  if (!ctx.client.isConnected) {
    await ctx.client.connect();
  }
});

/** The coordinator's session may stay open behind spawned workers. */
async function waitOrPartial(timeoutMs = 300_000): Promise<Trace> {
  try {
    return await ctx.collector.waitForCompletion(timeoutMs);
  } catch {
    const partial = ctx.collector.getTrace();
    if (!partial || partial.events.length === 0) {
      throw new Error("Trace collection timed out with zero events collected");
    }
    return partial;
  }
}

function countCalls(trace: Trace, toolName: string): number {
  return trace.toolCalls.filter((name) => name === toolName).length;
}

describe("#371 coordinator recovery on an approved task", () => {
  it("dispatches the approved task rather than re-submitting its plan", async () => {
    // --- Deterministic setup: a planApproval job with one APPROVED task, which
    // is the exact state the orchestrator leaves behind when a worker dies
    // holding a claim on a task whose plan was approved.
    const job = await createTestJob(ctx.client, {
      title: `Issue 371 Recovery Dispatch ${Date.now()}`,
      description:
        "A planned job whose worker died mid-task. Used to verify that recovery dispatches an approved task.",
      members: [],
      config: { planApproval: true },
    });
    jobIds.push(job.id);

    const runResult = await ctx.client.invokeTool<{
      coordinatorAgentId: string;
      runId: string;
      coordinationSessionKey: string;
    }>("job_run", {
      jobId: job.id,
      task: "Recover the stalled remediation task.",
    });

    // Task mutations are lane-guarded: only this run's own coordinator session
    // may add to or mutate the run, so the fixture invokes as that session.
    const asCoordinator = runResult.coordinationSessionKey;

    const task = await ctx.client.invokeTool<{ id: string }>(
      "task_add",
      {
        jobId: job.id,
        runId: runResult.runId,
        title: "Rebuild the missing summary document",
        description:
          "Write a short summary document covering the three findings the previous worker never delivered. " +
          "Save it into the job workspace as findings/summary.md.",
      },
      asCoordinator,
    );

    // Drive it to `approved` the way the lifecycle does: submit, then approve.
    const submitRes = await ctx.client.invokeTool(
      "task_submit_plan",
      {
        jobId: job.id,
        taskId: task.id,
        plan: "Collect the three findings, then write findings/summary.md.",
      },
      asCoordinator,
    );
    const approval = await ctx.client.invokeTool<{ approved?: boolean }>(
      "task_approve_plan",
      { jobId: job.id, taskId: task.id },
      asCoordinator,
    );
    expect(approval.approved).toBe(true);

    const seeded = await ctx.ssh.queryDb(
      `SELECT status FROM tasks WHERE id = '${task.id}'`,
    );
    expect(seeded[0]?.status).toBe("approved");

    // --- The agent turn. Phrased as the orchestrator's own recovery message
    // would reach a coordinator on wake. It deliberately does NOT name a tool:
    // naming one would prove nothing about the coordinator's choice.
    ctx.collector.collect(runResult.coordinationSessionKey);
    await ctx.client.sendMessage(
      runResult.coordinationSessionKey,
      `Recovery: the worker on task ${task.id} ("Rebuild the missing summary document") died without ` +
        `producing any output, and the task has come back with its plan still approved. ` +
        `Get that task moving again now. Do not ask me anything -- decide and act.`,
      runResult.coordinatorAgentId,
    );

    const trace = await waitOrPartial();
    // Layer 2 is non-deterministic; always record the trajectory so a future
    // failure can be read without a re-run.
    console.error(`[371] coordinator trajectory: [${trace.toolCalls.join(", ")}]`);

    // The behaviour the fix exists to produce: the coordinator dispatches.
    expectToolCalled(trace, "task_spawn_worker");

    // And it does not sit in the plan step. Pre-fix, the refusal named no
    // alternative, so the coordinator had nothing to move on to; one attempt
    // that then recovers is acceptable, a loop is the live failure.
    const submitAttempts = countCalls(trace, "task_submit_plan");
    expect(
      submitAttempts,
      `coordinator called task_submit_plan ${submitAttempts}x on an approved task; ` +
        `trajectory: [${trace.toolCalls.join(", ")}]`,
    ).toBeLessThanOrEqual(1);

    // If it did try the plan step, the routed refusal must have redirected it:
    // the dispatch has to come after, not before.
    if (submitAttempts === 1) {
      expect(
        trace.toolCalls.lastIndexOf("task_spawn_worker"),
        `dispatch must follow the refused plan submission; trajectory: [${trace.toolCalls.join(", ")}]`,
      ).toBeGreaterThan(trace.toolCalls.indexOf("task_submit_plan"));
    }

    // The task must actually leave `approved` -- the live symptom was a task
    // that never started, whatever the coordinator said it was doing.
    const after = await ctx.ssh.queryDb(`SELECT status FROM tasks WHERE id = '${task.id}'`);
    expect(["claimed", "done"]).toContain(after[0]?.status);
  }, 420_000);
});
