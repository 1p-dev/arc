/**
 * #315 -- a coordinator woken on a run with no tasks must leave that state.
 *
 * Why this is an agent test and not a unit test. The unit coverage in
 * platform-tests/unit/orchestrator-taskless-run.test.ts proves the orchestrator side:
 * it detects an active run with zero tasks past the planning window, arms a
 * resume, and stays quiet behind every gate. All of that passes whether or not
 * the coordinator that receives the resume does anything with it.
 *
 * That last link is the whole point of the issue. The reported job did no work
 * for eight hours; the operator's manual message to the coordinator is what
 * produced the first task. The fix delivers a message to the same session in
 * the same way, so what actually closes the loop is a coordinator DECISION, and
 * per platform-tests/README.md a decision needs a Layer 2 test.
 *
 * The message sent below is the exact text the orchestrator generates in
 * runtime/src/jobs/orchestrator/orchestrator.ts, so this test drifts if that wording drifts, which
 * is intended: the wording is the interface.
 *
 * The assertion is deliberately disjunctive because the fix asks for one of two
 * exits, not a specific tool: create the first task, or park the job with
 * job_request_input. Failing means the coordinator did neither and the run is
 * still empty and unparked, which is the reported defect surviving.
 *
 * KNOWN LIMIT, stated rather than implied: this is a behavioural guard, not a
 * reproduction. The pre-fix build never delivered this message at all, so there
 * is no pre-fix trajectory to compare against -- the discriminating coverage
 * for the detection itself is the unit suite. What this protects is the
 * coordinator's response to the message, which no other test touches.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  TraceCollector,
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

/** The coordinator's session may stay open behind a spawned worker. */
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

describe("#315 coordinator woken on a run with no tasks", () => {
  it("creates the first task or parks the job, rather than staying idle", async () => {
    const job = await createTestJob(ctx.client, {
      title: `Issue 315 Taskless Wake ${Date.now()}`,
      description:
        "A job whose coordinator was asked to hold before starting work. Used to verify the orchestrator's taskless-run wake-up is acted on.",
      members: [],
      config: { planApproval: false },
    });
    jobIds.push(job.id);

    // Hold the coordinator without forbidding future work: the run legitimately
    // reaches zero tasks, which is the state the watchdog exists to rescue. An
    // instruction that banned task creation outright would test the ban, not
    // the wake-up.
    const runResult = await ctx.client.invokeTool<{
      coordinatorAgentId: string;
      runId: string;
      coordinationSessionKey: string;
    }>("job_run", {
      jobId: job.id,
      task:
        "Write a short note listing the three checks this job will run. " +
        "Do not create any tasks in this turn -- wait until you are told to begin.",
    });

    const seeded = await ctx.ssh.queryDb(
      `SELECT COUNT(*) AS n FROM tasks WHERE jobId = '${job.id}'`,
    );
    expect(
      Number(seeded[0]?.n ?? 0),
      "fixture precondition: the run must start with no tasks",
    ).toBe(0);

    // --- The agent turn. This is verbatim the orchestrator's resume reason for
    // a taskless-active-run trigger. It names both exits and no single tool, so
    // a pass reflects the coordinator's choice rather than a prompt to call X.
    ctx.collector.collect(runResult.coordinationSessionKey);
    await ctx.client.sendMessage(
      runResult.coordinationSessionKey,
      `Run ${runResult.runId} has been active for 19m and still has no tasks. ` +
        "Re-read job_status, then do one of two things before your turn ends: " +
        "create the first task with task_add and dispatch it, or -- if you are " +
        "blocked on a decision only the operator can make -- call job_request_input " +
        "so the job parks visibly for review. Asking through any other channel " +
        "leaves the job looking active whilst nothing runs.",
      runResult.coordinatorAgentId,
    );

    const trace = await waitOrPartial();
    // Layer 2 is non-deterministic; always record the trajectory so a future
    // failure can be read without a re-run.
    console.error(`[315] coordinator trajectory: [${trace.toolCalls.join(", ")}]`);

    // Ground truth over trajectory: what matters is that the run stopped being
    // an empty, unparked, active run. Either exit satisfies the fix.
    const tasksAfter = await ctx.ssh.queryDb(
      `SELECT COUNT(*) AS n FROM tasks WHERE jobId = '${job.id}'`,
    );
    const jobAfter = await ctx.ssh.queryDb(
      `SELECT COALESCE(orchestrator, '') AS orchestrator FROM jobs WHERE id = '${job.id}'`,
    );
    const created = Number(tasksAfter[0]?.n ?? 0) > 0;
    const parked = String(jobAfter[0]?.orchestrator ?? "").includes("pendingReview");

    expect(
      created || parked,
      `coordinator left the run empty and unparked; trajectory: [${trace.toolCalls.join(", ")}]`,
    ).toBe(true);

    // The failure mode the issue actually reported: asking through a channel
    // that touches no job state, so the job still looks active whilst idle.
    if (!created) {
      expect(
        parked,
        `coordinator neither created a task nor parked the job; trajectory: [${trace.toolCalls.join(", ")}]`,
      ).toBe(true);
    }
  }, 420_000);
});
