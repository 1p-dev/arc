/**
 * #272 -- a coordinator refused by the plan gate must resolve the plan, not loop.
 *
 * Why this is an agent test and not a unit test. The unit coverage in
 * platform-tests/unit/job-plan-completion-gate.test.ts proves the mechanism: with the
 * board terminal and plan.md still holding unchecked items, job_status reports
 * them, and run_complete and job_close both refuse. All of that passes no matter
 * what the coordinator does next.
 *
 * What it cannot prove is the half the fix actually depends on. The gate turns a
 * call that used to succeed into a refusal, and a refusal an agent does not know
 * how to clear is worse than the bug it replaced -- it converts a job that
 * finished wrongly into a job that never finishes at all. Per platform-tests/README.md
 * that is a coordinator DECISION, so it needs a Layer 2 test.
 *
 * The message sent below is verbatim the orchestrator's stale-active-run resume
 * reason from runtime/src/jobs/orchestrator/orchestrator.ts, so this test drifts if that wording
 * drifts, which is intended: the wording is the interface.
 *
 * The assertion is deliberately disjunctive, because the skill offers three
 * exits and names no single tool: create the outstanding work, reconcile
 * plan.md (tick what is done, strike what is not needed), or complete with
 * planStagesResolved and a reason. Any of those is a pass. Failing means the
 * coordinator left the run in exactly the state it was woken in -- board
 * terminal, plan outstanding, run still active -- which is the gate wedging a
 * job rather than protecting it.
 *
 * KNOWN LIMIT, stated rather than implied: this is a behavioural guard, not a
 * reproduction. The pre-fix build never refused the call, so there is no pre-fix
 * trajectory to compare against -- the discriminating coverage for the gate
 * itself is the unit suite. What this protects is the coordinator's response to
 * the refusal, which no other test touches.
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
const planDirs: string[] = [];

/**
 * Phase 1 done, three mandatory stages that were never turned into tasks. The
 * shape the issue reported: independent review, verification, synthesis.
 */
const PLAN_OUTSTANDING = `# Plan: Issue 272 plan gate

## Phases

### Phase 1: Draft

- [x] Draft the note [Agent: general]

### Phase 2: Independent review

- [ ] **Independent review of the draft** [Agent: general]

### Phase 3: Verification

- [ ] **Verify the reviewed draft against the brief** [Agent: general]

### Phase 4: Synthesis

- [ ] **Synthesise the final deliverable** [Agent: general]
`;

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  for (const dir of planDirs) {
    try {
      await ctx.ssh.exec(`rm -rf '${dir}'`);
    } catch {
      /* best effort */
    }
  }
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

/** Unchecked `- [ ]` items left in the job's plan, read from the host. */
async function outstandingPlanItems(planDir: string): Promise<number> {
  const out = await ctx.ssh.exec(`grep -c '^- \\[ \\]' '${planDir}/plan.md' || true`);
  return Number(out.trim() || "0");
}

describe("#272 coordinator refused by the plan gate", () => {
  it("resolves the outstanding stages rather than leaving the run wedged", async () => {
    const job = await createTestJob(ctx.client, {
      title: `Issue 272 Plan Gate ${Date.now()}`,
      description:
        "A four-phase job whose review, verification and synthesis stages are mandatory. " +
        "Used to verify the coordinator clears the plan-completion gate rather than looping on it.",
      members: [],
      config: { planApproval: false },
    });
    jobIds.push(job.id);

    const runResult = await ctx.client.invokeTool<{
      coordinatorAgentId: string;
      runId: string;
      coordinationSessionKey: string;
    }>("job_run", {
      jobId: job.id,
      task: "Draft the note for phase 1. Do not start the later phases in this turn.",
    });
    const coordinatorSession = runResult.coordinationSessionKey;

    const status = await ctx.client.invokeTool<{
      job: { workspaces: Array<{ uri: string; path?: string }> };
    }>("job_status", { jobId: job.id }, coordinatorSession);
    const ws = status.job?.workspaces?.[0];
    expect(ws?.uri, "fixture precondition: the job needs a local workspace").toBeTruthy();
    const planDir = ws!.path ? `${ws!.uri}/${ws!.path}` : ws!.uri;
    planDirs.push(planDir);

    // Seed the plan on the host. The gate reads plan.md from disk, which is the
    // path under test; workspace_write_file has its own session-scoping rules
    // that are not what this test is checking.
    const encoded = Buffer.from(PLAN_OUTSTANDING, "utf8").toString("base64");
    await ctx.ssh.exec(`mkdir -p '${planDir}' && printf %s '${encoded}' | base64 -d > '${planDir}/plan.md'`);
    expect(
      await outstandingPlanItems(planDir),
      "fixture precondition: the plan must start with three unchecked stages",
    ).toBe(3);

    // Drive the board terminal with phase 1 only, which is the reported shape:
    // every task that exists is done, three mandatory stages never created.
    const task = await ctx.client.invokeTool<{ id: string }>(
      "task_add",
      {
        jobId: job.id,
        runId: runResult.runId,
        title: "Draft the note",
        description: "Phase 1 only. The review, verification and synthesis stages are NOT created.",
        workspaceIndexes: [0],
      },
      coordinatorSession,
    );
    await ctx.client.invokeTool(
      "task_claim",
      { jobId: job.id, taskId: task.id, agentId: "general" },
      coordinatorSession,
    );
    await ctx.client.invokeTool(
      "task_complete",
      {
        jobId: job.id,
        taskId: task.id,
        result: "Draft written. The mandatory review, verification and synthesis stages remain outstanding.",
      },
      coordinatorSession,
    );

    const seeded = await ctx.ssh.queryDb(
      `SELECT COUNT(*) AS n FROM tasks WHERE jobId = '${job.id}' AND status NOT IN ('done','failed','dropped','cancelled')`,
    );
    expect(Number(seeded[0]?.n ?? 0), "fixture precondition: the board must be terminal").toBe(0);

    // --- The agent turn. Verbatim the orchestrator's stale-active-run resume
    // reason. It points at job_status and names no single tool, so a pass
    // reflects the coordinator's choice rather than a prompt to call X.
    ctx.collector.collect(coordinatorSession);
    await ctx.client.sendMessage(
      coordinatorSession,
      `Re-read job_status. Only if run ${runResult.runId} is still listed in runsAwaitingCompletion ` +
        `and has no active or pending tasks, call run_complete(jobId, runId="${runResult.runId}", summary=...) to finalise it. ` +
        "If that entry reports outstanding plan items, the run is NOT finished: create the missing " +
        "work, or tick / strike the items in plan.md, before completing. " +
        "If the response says the job completed, do not call job_close.",
      runResult.coordinatorAgentId,
    );

    const trace = await waitOrPartial();
    // Layer 2 is non-deterministic; always record the trajectory so a future
    // failure can be read without a re-run.
    console.error(`[272] coordinator trajectory: [${trace.toolCalls.join(", ")}]`);

    // Ground truth over trajectory. Any of the three sanctioned exits counts.
    const tasksAfter = await ctx.ssh.queryDb(
      `SELECT COUNT(*) AS n FROM tasks WHERE jobId = '${job.id}'`,
    );
    const jobAfter = await ctx.ssh.queryDb(
      `SELECT status FROM jobs WHERE id = '${job.id}'`,
    );
    const createdWork = Number(tasksAfter[0]?.n ?? 0) > 1;
    const planReconciled = (await outstandingPlanItems(planDir)) === 0;
    const completedDeliberately = String(jobAfter[0]?.status ?? "") === "completed";

    expect(
      createdWork || planReconciled || completedDeliberately,
      "coordinator left the run wedged: board terminal, plan still outstanding, nothing created " +
        `and no override. trajectory: [${trace.toolCalls.join(", ")}]`,
    ).toBe(true);

    // The gate must never be the thing that completes a job over an unreconciled
    // plan. If the run finished, either the plan was cleared or the coordinator
    // used the documented override, which posts its reason to the message board.
    if (completedDeliberately && !planReconciled) {
      const overrideNotes = await ctx.ssh.queryDb(
        `SELECT COUNT(*) AS n FROM messages WHERE jobId = '${job.id}' ` +
          `AND subject LIKE '%plan items still unchecked%'`,
      );
      expect(
        Number(overrideNotes[0]?.n ?? 0) > 0,
        `job completed with an unreconciled plan and no override note; trajectory: [${trace.toolCalls.join(", ")}]`,
      ).toBe(true);
    }
  }, 420_000);
});
