/**
 * Issue #272 -- terminal task state must not mask missing mandatory plan stages.
 *
 * The reported failure: a multi-stage planning job whose independent review,
 * verification and synthesis stages were never turned into tasks. Every task
 * that DID exist was terminal, so the orchestrator read the objective as met and
 * pushed the coordinator at run_complete / job_close. The board was complete;
 * the job was not.
 *
 * The plan document is what carries the objective, so these cover the completion
 * path asking it -- and, just as importantly, the four ways a job must still be
 * able to finish: no plan at all, a plan whose items are ticked, a stage struck
 * as not needed, and an explicit override.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { createJobCloseTool } from "../../easyclaw/src/agents/tools/jobs/job-close.js";
import { createJobStatusTool } from "../../easyclaw/src/agents/tools/jobs/job-status.js";
import { createRunCompleteTool } from "../../easyclaw/src/agents/tools/jobs/run-complete.js";
import { parsePlanCheckboxes } from "../../easyclaw/src/jobs/model/plan-progress.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { listMessages } from "../../easyclaw/src/jobs/store/mailbox.js";
import { saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

const JOB_ID = "job-plan-gate";
const RUN_ID = "run-plan-gate";
const SECOND_RUN_ID = "run-plan-gate-2";

/** The reported shape: phase 1 done, three mandatory stages never created. */
const PLAN_OUTSTANDING = `# Plan: Multi-stage planning job

## Phases

### Phase 1: Draft

- [x] Draft the proposal [Agent: worker]

### Phase 2: Independent review

- [ ] **Independent review of the draft** [Agent: reviewer]

### Phase 3: Verification

- [ ] **Verify the reviewed draft against the brief** [Agent: verifier]

### Phase 4: Synthesis

- [ ] **Synthesise the final deliverable** [Agent: synthesiser]
`;

const PLAN_ALL_DONE = PLAN_OUTSTANDING.replace(/- \[ \]/g, "- [x]");

/** A coordinator dropping stages it judged unnecessary, recorded in the plan. */
const PLAN_STAGES_STRUCK = PLAN_OUTSTANDING.replace(
  /- \[ \]/g,
  "- [-] dropped, not needed --",
);

let tmp: string;
let workspace: string;

function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    title: "Multi-stage planning job",
    description: "Draft, review, verify, synthesise.",
    status: "active",
    createdAt: ago(60),
    updatedAt: ago(60),
    workspaces: [{ provider: "local", uri: workspace, workspaceId: "ws-plan-gate" }],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
    ...overrides,
  } as Job;
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Produce the deliverable",
    createdAt: ago(60),
    status: "active",
    tasks: ["task-1"],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: `coordination:${JOB_ID}`,
    ...overrides,
  } as Run;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    jobId: JOB_ID,
    runId: RUN_ID,
    title: "Draft the proposal",
    description: "Draft it",
    status: "done",
    createdBy: "coordinator",
    createdAt: ago(60),
    completedAt: ago(30),
    dependsOn: [],
    ...overrides,
  } as Task;
}

async function seed(planMarkdown: string | null, overrides: {
  job?: Partial<Job>;
  runs?: Run[];
  tasks?: Task[];
} = {}) {
  if (planMarkdown !== null) {
    fs.writeFileSync(path.join(workspace, "plan.md"), planMarkdown, "utf8");
  }
  await saveJob(makeJob(overrides.job));
  await saveRuns(JOB_ID, overrides.runs ?? [makeRun()]);
  await saveTasks(JOB_ID, overrides.tasks ?? [makeTask()]);
}

function parse(result: { content: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}");
}

async function completeRun(params: Record<string, unknown> = {}) {
  return parse(
    (await createRunCompleteTool().execute("call", {
      jobId: JOB_ID,
      runId: RUN_ID,
      summary: "Draft delivered.",
      ...params,
    })) as { content: Array<{ text?: string }> },
  );
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plan-gate-"));
  workspace = path.join(tmp, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  setDbPathForTests(path.join(tmp, "jobs.db"));
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("plan checkbox parsing", () => {
  it("counts only literal empty boxes as outstanding", () => {
    const { outstanding, total } = parsePlanCheckboxes(
      ["- [ ] open", "- [x] done", "- [X] done", "- [-] dropped", "* [ ] open too", "plain line"].join("\n"),
    );
    expect(outstanding).toEqual(["open", "open too"]);
    expect(total).toBe(5);
  });

  it("ignores checkboxes inside fenced code blocks", () => {
    const { outstanding } = parsePlanCheckboxes(
      ["- [ ] real work", "```md", "- [ ] an example in a code sample", "```"].join("\n"),
    );
    expect(outstanding).toEqual(["real work"]);
  });
});

describe("#272 completion gate", () => {
  it("job_status reports the outstanding stages instead of asserting the run is done", async () => {
    await seed(PLAN_OUTSTANDING);

    const payload = parse(
      (await createJobStatusTool().execute("call", { jobId: JOB_ID })) as {
        content: Array<{ text?: string }>;
      },
    );
    const awaiting = (payload.runsAwaitingCompletion as Array<Record<string, unknown>>)[0];

    expect(awaiting.action).toBe("check_plan_then_run_complete");
    expect(awaiting.outstandingCount).toBe(3);
    expect(awaiting.outstanding).toEqual([
      "**Independent review of the draft** [Agent: reviewer]",
      "**Verify the reviewed draft against the brief** [Agent: verifier]",
      "**Synthesise the final deliverable** [Agent: synthesiser]",
    ]);
    // The pre-fix payload asserted completeness outright. It must not any more.
    expect(awaiting.reason).not.toContain("All tasks are done");
  });

  it("run_complete refuses to finalise the last run while stages are outstanding", async () => {
    await seed(PLAN_OUTSTANDING);

    const payload = await completeRun();

    expect(payload.error).toBe("plan_stages_outstanding");
    expect(payload.outstandingCount).toBe(3);
    expect(payload.planPath).toBe("plan.md");
    expect(String(payload.message)).toContain("Independent review of the draft");

    const job = await getJob(JOB_ID);
    expect(job?.status).toBe("active");
  });

  it("job_close refuses while stages are outstanding", async () => {
    await seed(PLAN_OUTSTANDING, { runs: [makeRun({ status: "done" })] });

    const payload = parse(
      (await createJobCloseTool().execute("call", {
        jobId: JOB_ID,
        summary: "Done.",
      })) as { content: Array<{ text?: string }> },
    );

    expect(payload.error).toBe("plan_stages_outstanding");
    expect((await getJob(JOB_ID))?.status).toBe("active");
  });

  it("job_close honours its own override, and refuses it without a reason", async () => {
    // job_close carries a second copy of the gate. It is the blunter path --
    // it also marks planned runs "skipped" -- so its override must behave
    // exactly like run_complete's rather than drifting.
    await seed(PLAN_OUTSTANDING, { runs: [makeRun({ status: "done" })] });
    const close = (params: Record<string, unknown> = {}) =>
      createJobCloseTool().execute("call", { jobId: JOB_ID, summary: "Done.", ...params }) as Promise<{
        content: Array<{ text?: string }>;
      }>;

    expect(parse(await close({ planStagesResolved: true })).error).toBe("plan_override_needs_reason");
    expect((await getJob(JOB_ID))?.status).toBe("active");

    const accepted = parse(
      await close({
        planStagesResolved: true,
        planStagesResolvedReason: "Operator accepted the draft; later stages dropped.",
      }),
    );
    expect(accepted.error).toBeUndefined();
    expect(accepted.closed).toBe(true);
    expect((await getJob(JOB_ID))?.status).toBe("completed");

    const messages = await listMessages(JOB_ID);
    const note = messages.find((m) => m.subject?.includes("plan items still unchecked"));
    expect(note?.body).toContain("Operator accepted the draft");
  });

  it("lets a mid-pipeline run finish while later phases are still unchecked", async () => {
    // The false positive that would stall every pipeline job: run 1 of 2 is
    // legitimately complete with phases 2-4 outstanding. Only the run that
    // would complete the JOB is gated.
    await seed(PLAN_OUTSTANDING, {
      job: { runs: [RUN_ID, SECOND_RUN_ID] },
      runs: [
        makeRun(),
        {
          id: SECOND_RUN_ID,
          jobId: JOB_ID,
          instruction: "Review, verify, synthesise",
          createdAt: ago(60),
          status: "planned",
          tasks: [],
          dependsOn: [RUN_ID],
          order: 1,
        } as Run,
      ],
    });

    const payload = await completeRun();

    expect(payload.error).toBeUndefined();
    expect(payload.completed).toBe(true);
    expect((await getJob(JOB_ID))?.status).toBe("active");
  });

  it("completes normally when the plan has nothing outstanding", async () => {
    await seed(PLAN_ALL_DONE);

    const payload = await completeRun();

    expect(payload.error).toBeUndefined();
    expect((await getJob(JOB_ID))?.status).toBe("completed");
  });

  it("completes when the coordinator strikes the stages it does not need", async () => {
    await seed(PLAN_STAGES_STRUCK);

    const payload = await completeRun();

    expect(payload.error).toBeUndefined();
    expect((await getJob(JOB_ID))?.status).toBe("completed");
  });

  it("completes when the job never had a plan", async () => {
    await seed(null);

    const payload = await completeRun();

    expect(payload.error).toBeUndefined();
    expect((await getJob(JOB_ID))?.status).toBe("completed");
  });

  it("honours the override and records the reason for the operator", async () => {
    await seed(PLAN_OUTSTANDING);

    const payload = await completeRun({
      planStagesResolved: true,
      planStagesResolvedReason: "Operator accepted the draft as final; review stages dropped.",
    });

    expect(payload.error).toBeUndefined();
    expect((await getJob(JOB_ID))?.status).toBe("completed");

    const messages = await listMessages(JOB_ID);
    const note = messages.find((m) => m.subject?.includes("plan items still unchecked"));
    expect(note?.body).toContain("Operator accepted the draft as final");
  });

  it("refuses an override with no reason, so the gate cannot be waved through", async () => {
    await seed(PLAN_OUTSTANDING);

    const payload = await completeRun({ planStagesResolved: true });

    expect(payload.error).toBe("plan_override_needs_reason");
    expect((await getJob(JOB_ID))?.status).toBe("active");
  });
});
