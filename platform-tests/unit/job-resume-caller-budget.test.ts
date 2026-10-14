import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { getJob, saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { createJobResumeTool } from "../../runtime/src/agents/tools/jobs/job-resume.js";
import { resumeBudgetExhausted } from "../../runtime/src/jobs/model/safety.js";
import type { Job } from "../../runtime/src/orchestration/types.js";

/**
 * The resume budget and the bail-out gate belong to the operator (#632).
 *
 * `job_resume` used to zero `resumeAttempts` and clear `bailedOutAt` for any
 * caller, and the coordinator's own skill tells it to call the tool to clear an
 * attention flag. So every pass through a failing resume loop refilled the
 * budget it had just spent: one prod job dispatched ten resumes in 27 minutes
 * with the attempt counter reading 1,1,1,3,3,1,2,1,2,1 and never reached a cap
 * of three. The gate at `orchestrator.ts:1016` is written against a manual
 * operator reset; an agent was never meant to be able to clear it.
 *
 * A job's own coordinator and workers run in sessions keyed
 * `agent:<id>:subagent:job-<jobId>-…`, which is how the tool tells "the job
 * resuming itself" from an operator picking it back up.
 */

const JOB_ID = "55555555-5555-4555-8555-555555555555";
const RUN_ID = "66666666-6666-4666-8666-666666666666";
const COORDINATOR_SESSION = `agent:coordinator:subagent:job-${JOB_ID}-${RUN_ID}`;
const WORKER_SESSION = `agent:arya:subagent:job-${JOB_ID}-task-1`;
const OPERATOR_CHAT = "agent:main:aa:9b1563e8-cdc2-4dac-ac38-1d78a477029d";

let directory: string;

function spentJob(): Job {
  const now = new Date().toISOString();
  return {
    id: JOB_ID,
    slug: "budget",
    title: "Budget",
    shortDescription: "A job that has spent its resume budget.",
    description: "Do the work.",
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members: [],
      config: { planApproval: false, requirePlanning: false },
    },
    runs: [RUN_ID],
    orchestrator: {
      needsResume: true,
      resumeAttempts: 3,
      bailedOutAt: now,
      needsOperatorAt: now,
      needsOperatorReason: "Resume blocked by maxResumeAttempts=3.",
      operatorAlertedAt: now,
    },
  } as Job;
}

async function resumeAs(sessionKey: string | undefined) {
  await saveJob(spentJob());
  const dispatch = vi.fn(async () => true);
  await createJobResumeTool(dispatch, sessionKey).execute("resume", {
    jobId: JOB_ID,
    reason: "picking the work back up",
  });
  return (await getJob(JOB_ID))!;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-resume-caller-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("job_resume budget ownership", () => {
  it("leaves the budget and the bail-out alone when the job's own coordinator asks", async () => {
    const job = await resumeAs(COORDINATOR_SESSION);

    expect(job.orchestrator?.resumeAttempts).toBe(3);
    expect(job.orchestrator?.bailedOutAt).toBeTruthy();
    // The attention flag still clears -- a coordinator told to clear it and get
    // back to work still can.
    expect(job.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(job.orchestrator?.operatorAlertedAt).toBeUndefined();
    expect(job.orchestrator?.needsResume).toBe(true);
  });

  it("leaves them alone for a worker of the same job too", async () => {
    const job = await resumeAs(WORKER_SESSION);

    expect(job.orchestrator?.resumeAttempts).toBe(3);
    expect(job.orchestrator?.bailedOutAt).toBeTruthy();
  });

  it("resets both when an operator chat asks", async () => {
    const job = await resumeAs(OPERATOR_CHAT);

    expect(job.orchestrator?.resumeAttempts).toBe(0);
    expect(job.orchestrator?.bailedOutAt).toBeUndefined();
    expect(job.orchestrator?.needsOperatorAt).toBeUndefined();
  });

  it("resets both when there is no caller session at all (the UI path)", async () => {
    const job = await resumeAs(undefined);

    expect(job.orchestrator?.resumeAttempts).toBe(0);
    expect(job.orchestrator?.bailedOutAt).toBeUndefined();
  });

  it("terminates an agent-driven loop: the budget stays exhausted and the bail-out stands", async () => {
    // Three passes of the loop the fix exists to stop.
    let job = await resumeAs(COORDINATOR_SESSION);
    for (let pass = 0; pass < 2; pass += 1) {
      await saveJob(job);
      const dispatch = vi.fn(async () => true);
      await createJobResumeTool(dispatch, COORDINATOR_SESSION).execute("resume", {
        jobId: JOB_ID,
        reason: `pass ${pass}`,
      });
      job = (await getJob(JOB_ID))!;
    }

    expect(resumeBudgetExhausted(job, 3)).toBe(true);
    // `orchestrator.ts` refuses to dispatch while this is set, so the loop ends
    // here and the operator is the one who decides what happens next.
    expect(job.orchestrator?.bailedOutAt).toBeTruthy();
  });

  it("does not point the job's operator chat at its own coordinator", async () => {
    const agentResumed = await resumeAs(COORDINATOR_SESSION);
    expect(agentResumed.operatorSession).toBeUndefined();

    const operatorResumed = await resumeAs(OPERATOR_CHAT);
    expect(operatorResumed.operatorSession).toBe(OPERATOR_CHAT);
  });
});
