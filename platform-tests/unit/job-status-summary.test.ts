import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { appendMessage } from "../../runtime/src/jobs/store/mailbox.js";
import { insertRun } from "../../runtime/src/jobs/store/runs.js";
import { insertTask } from "../../runtime/src/jobs/store/tasks.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { createJobStatusTool } from "../../runtime/src/agents/tools/jobs/job-status.js";
import type { Job, MailboxMessage, Run, Task } from "../../runtime/src/orchestration/types.js";

/**
 * `job_status` answers with a summary, and the bulk is opt-in.
 *
 * It used to return the whole job document on every call: the brief, every run
 * repeating that brief as `instruction`, every task's description, result and
 * artifacts, and the last ten messages. A coordinator polling a large job kept
 * a complete copy in its transcript each time -- on one 202-task job that was
 * roughly 77,000 characters a call, made 86 times in a single thread, which is
 * most of how that thread reached 800k tokens.
 *
 * These tests are red on the old code: the default payload was unbounded in the
 * size of the job's prose and carried every field asserted absent below.
 */

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const TASK_COUNT = 200;

// Realistic prose, not filler: the point of the cut is that a real job carries a
// lot of it and used to re-send all of it every call.
const BRIEF = "Reconcile the approved build against the live site. ".repeat(60);
const TASK_DESCRIPTION = "Check the rendered page against the approved reference and record every difference. ".repeat(20);
const TASK_RESULT = "Compared the rendered output with the approved reference; recorded the differences in the workspace. ".repeat(20);

let directory: string;

function buildJob(): Job {
  const now = new Date().toISOString();
  return {
    id: JOB_ID,
    slug: "reconciliation",
    title: "Approved Build Reconciliation",
    shortDescription: "Reconcile the approved build against the live site.",
    description: BRIEF,
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [{ provider: "local", uri: "/workspaces/acme", workspaceId: "ws-1", path: "jobs/2026/Aug/reconciliation" }],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members: [{ agentId: "arya", role: "worker" }],
      config: { planApproval: false, requirePlanning: false },
    },
    runs: [RUN_ID],
    plan: undefined,
    planUpdatedAt: undefined,
  } as Job;
}

function buildTask(index: number): Task {
  const terminal = index % 2 === 0;
  return {
    id: `task-${String(index).padStart(4, "0")}`,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: `Reconcile section ${index}`,
    description: TASK_DESCRIPTION,
    status: terminal ? "done" : "pending",
    assignedTo: "arya",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
    ...(terminal ? { result: TASK_RESULT, completedAt: new Date().toISOString() } : {}),
  } as Task;
}

async function seed(): Promise<void> {
  await saveJob(buildJob());
  const run: Run = {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: BRIEF,
    createdAt: new Date().toISOString(),
    status: "active",
    tasks: [],
    dependsOn: [],
    plan: BRIEF,
    summary: undefined,
    order: 0,
  };
  await insertRun(run);
  for (let index = 0; index < TASK_COUNT; index += 1) await insertTask(JOB_ID, buildTask(index));
  const message: MailboxMessage = {
    id: "msg-1",
    jobId: JOB_ID,
    fromAgentId: "arya",
    body: TASK_RESULT,
    sentAt: new Date().toISOString(),
    readBy: [],
  };
  await appendMessage(JOB_ID, message);
}

async function status(args: Record<string, unknown> = {}) {
  const result = await createJobStatusTool().execute("status", { jobId: JOB_ID, ...args });
  const text = String(result.content[0].text);
  return { text, body: JSON.parse(text) as Record<string, any> };
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "job-status-summary-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  await seed();
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("job_status summary", () => {
  it("stays under a fixed size for a 200-task job and carries none of the prose", async () => {
    const { text, body } = await status();

    // The old payload on this fixture is several hundred KB. The bound is
    // deliberately generous -- it is here to catch prose coming back, not to
    // police a few bytes.
    expect(text.length).toBeLessThan(64_000);

    expect(text).not.toContain(BRIEF.slice(0, 60));
    expect(text).not.toContain(TASK_DESCRIPTION.slice(0, 60));
    expect(text).not.toContain(TASK_RESULT.slice(0, 60));
    expect(body.job).not.toHaveProperty("description");
    expect(body).not.toHaveProperty("taskList");
    expect(body).not.toHaveProperty("recentMessages");
    for (const row of body.taskBoard) {
      expect(row).not.toHaveProperty("description");
      expect(row).not.toHaveProperty("result");
    }
    for (const run of body.runs) {
      expect(run).not.toHaveProperty("instruction");
      expect(run).not.toHaveProperty("plan");
    }
  });

  it("keeps the parts a coordinator acts on", async () => {
    const { body } = await status();

    expect(body.job).toMatchObject({
      id: JOB_ID,
      title: "Approved Build Reconciliation",
      status: "active",
      workspaces: [{ workspaceId: "ws-1", uri: "/workspaces/acme", path: "jobs/2026/Aug/reconciliation" }],
    });
    expect(body.job.team).toMatchObject({ coordinator: "coordinator" });
    expect(body.attention).toHaveProperty("recommendedActions");
    expect(body).toHaveProperty("runsAwaitingCompletion");
    expect(body.tasks).toMatchObject({ done: TASK_COUNT / 2, pending: TASK_COUNT / 2 });
    expect(body.runsByStatus).toMatchObject({ active: 1 });
    expect(body.taskBoard).toHaveLength(TASK_COUNT);
    expect(body.taskBoard[0]).toMatchObject({
      id: "task-0000",
      title: "Reconcile section 0",
      status: "done",
      assignedTo: "arya",
    });
    expect(body.runs[0]).toMatchObject({ id: RUN_ID, status: "active", taskCount: 0 });
    expect(String(body.more)).toContain("detail");
    // `job.workspaces[0].uri` and `.path` are how callers locate plan.md and the
    // job directory -- an agent test reads exactly that. Pinned so a later trim
    // of this payload cannot collapse the list to a single object again.
    expect(body.job.workspaces[0].uri).toBe("/workspaces/acme");
    expect(body.job.workspaces[0].path).toBe("jobs/2026/Aug/reconciliation");
  });

  it("returns the prose only when it is asked for", async () => {
    const tasks = await status({ detail: ["tasks"] });
    expect(tasks.body.taskList[0].description).toBe(TASK_DESCRIPTION);
    expect(tasks.body.taskList.find((t: any) => t.status === "done").result).toBe(TASK_RESULT);
    expect(tasks.body).not.toHaveProperty("more");

    const runs = await status({ detail: ["runs"] });
    expect(runs.body.runDetail[0].instruction).toBe(BRIEF);
    expect(runs.body.runDetail[0].plan).toBe(BRIEF);

    const messages = await status({ detail: ["messages"] });
    expect(messages.body.recentMessages).toHaveLength(1);
    expect(messages.body.recentMessages[0].body).toBe(TASK_RESULT);
  });

  it("accepts a bare string for detail as well as an array", async () => {
    const { body } = await status({ detail: "tasks" });
    expect(body.taskList[0].description).toBe(TASK_DESCRIPTION);
  });

  it("returns one task in full without the other 199", async () => {
    const { text, body } = await status({ taskId: "task-0001" });

    expect(body.task).toMatchObject({ id: "task-0001", description: TASK_DESCRIPTION });
    expect(body).not.toHaveProperty("taskList");
    // One whole description is present; two hundred are not. Count the full
    // string, not a prefix -- the prose repeats a sentence, so a short prefix
    // occurs many times inside a single description.
    expect(text.split(TASK_DESCRIPTION).length - 1).toBe(1);
  });

  it("says so plainly when the task id does not exist", async () => {
    const { body } = await status({ taskId: "task-9999" });
    expect(body.task).toMatchObject({ error: "task_not_found", taskId: "task-9999" });
  });
});

/**
 * Issue #654: the summary above dropped `team.config`, and with it the sealed
 * Flowdown compile snapshot -- the only record of the operator pre-flight, the
 * readiness report and the consumed dispatch permit that `job_create` verified.
 *
 * That snapshot is what `flowdown-compile-coordinator` § 1 is told to require.
 * With no route to it (the coordinator's system context never carried it either)
 * a compile coordinator fell back to re-running `flowdown_check_capabilities`,
 * which without the sealed ingress contract answers `readyForJobDispatch: false`
 * -- so it returned `preflight_incomplete` and completed the job with no worker
 * dispatched. Only flows whose ingress needs no readiness report escaped, which
 * is why plain state-machine and agent-shape compiles kept working.
 *
 * The snapshot is a fixed handful of hashes and ids, so restoring it does not
 * reopen the size problem these tests exist to hold shut.
 */
const FLOWDOWN_JOB_ID = "33333333-3333-4333-8333-333333333333";
const SOURCE_HASH = "a".repeat(64);
const REVIEW_HASH = "b".repeat(64);
const CAPABILITY_DIGEST = "c".repeat(64);
const INGRESS_DIGEST = "d".repeat(64);
const PREFLIGHT_TOKEN = "e".repeat(64); // secret-scan-ok: fixture nonce, asserted absent below.
const PERMIT_TOKEN = "f".repeat(64); // secret-scan-ok: fixture nonce, asserted absent below.

function buildFlowdownJob(): Job {
  const now = new Date().toISOString();
  return {
    id: FLOWDOWN_JOB_ID,
    slug: "compile-verify-draft",
    title: "Compile Verify Draft",
    shortDescription: "Compile the verify-draft flow.",
    description: BRIEF,
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [{ provider: "local", uri: "/workspaces/acme", workspaceId: "ws-1", path: "jobs/2026/Aug/compile" }],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members: [{ agentId: "flowdown-compiler", role: "compiler" }],
      config: {
        planApproval: false,
        requirePlanning: false,
        workflow: {
          kind: "flowdown-compile",
          operation: "compile",
          flowPath: "/workspaces/acme/flows/verify-draft/FLOW.md",
          workspaceId: "ws-1",
          operatorPreflight: { version: 1, sourceHash: SOURCE_HASH, reviewHash: REVIEW_HASH, token: PREFLIGHT_TOKEN },
          readiness: {
            version: 1,
            reportId: "report-1",
            sourceHash: SOURCE_HASH,
            ingressContractDigest: INGRESS_DIGEST,
            readyForBuild: true,
            generatedAt: now,
          },
          dispatchPermit: {
            version: 1,
            sourceHash: SOURCE_HASH,
            reviewHash: REVIEW_HASH,
            capabilityReportDigest: CAPABILITY_DIGEST,
            capabilitiesReady: true,
            externalIngress: true,
            readinessReportId: "report-1",
            token: PERMIT_TOKEN,
          },
          credentials: [{ name: "support-mailbox", bindingId: "binding-1", consumer: "artifact", purpose: "reply" }],
          verification: {
            version: 1,
            operation: "compile",
            baseBuildId: null,
            verifiedAt: now,
            sourceHash: SOURCE_HASH,
            reviewHash: REVIEW_HASH,
            capabilityReportDigest: CAPABILITY_DIGEST,
            externalIngress: true,
            readinessRequired: true,
            readinessReportId: "report-1",
            ingressContractDigest: INGRESS_DIGEST,
            flowPath: "/workspaces/acme/flows/verify-draft/FLOW.md",
            workspaceId: "ws-1",
            complexity: { version: 1, mode: "simple", reason: null, signals: [] },
          },
        },
      },
    },
    runs: [],
    plan: undefined,
    planUpdatedAt: undefined,
  } as unknown as Job;
}

async function flowdownStatus(args: Record<string, unknown> = {}) {
  await saveJob(buildFlowdownJob());
  const result = await createJobStatusTool().execute("status", { jobId: FLOWDOWN_JOB_ID, ...args });
  const text = String(result.content[0].text);
  return { text, body: JSON.parse(text) as Record<string, any> };
}

describe("job_status carries the sealed Flowdown workflow (#654)", () => {
  it("returns the snapshot the compile coordinator is told to require", async () => {
    const { body } = await flowdownStatus();
    const workflow = body.job.team.config.workflow;

    expect(workflow).toMatchObject({
      kind: "flowdown-compile",
      operation: "compile",
      flowPath: "/workspaces/acme/flows/verify-draft/FLOW.md",
      workspaceId: "ws-1",
      operatorPreflight: { sourceHash: SOURCE_HASH, reviewHash: REVIEW_HASH },
      readiness: { reportId: "report-1", ingressContractDigest: INGRESS_DIGEST, readyForBuild: true },
      dispatchPermit: { capabilityReportDigest: CAPABILITY_DIGEST, readinessReportId: "report-1" },
      credentials: [{ name: "support-mailbox", bindingId: "binding-1" }],
      verification: {
        readinessRequired: true,
        ingressContractDigest: INGRESS_DIGEST,
        capabilityReportDigest: CAPABILITY_DIGEST,
        complexity: { mode: "simple" },
      },
    });
  });

  /**
   * The admission nonces are not part of what the coordinator needs: every
   * downstream check (`task_spawn_worker`, `job_run`) revalidates the STORED
   * snapshot, never a caller-supplied copy. They stay server-side.
   */
  it("does not hand the coordinator the admission nonces", async () => {
    const { text, body } = await flowdownStatus();
    const workflow = body.job.team.config.workflow;

    expect(workflow.operatorPreflight).not.toHaveProperty("token");
    expect(workflow.dispatchPermit).not.toHaveProperty("token");
    expect(text).not.toContain(PREFLIGHT_TOKEN);
    expect(text).not.toContain(PERMIT_TOKEN);
  });

  /**
   * Control on the size cut this file exists to hold: the snapshot is a fixed
   * handful of fields, and an ordinary job still carries no `config` at all.
   */
  it("adds nothing to a job that has no Flowdown workflow", async () => {
    const { body } = await status();
    expect(body.job.team).toMatchObject({ coordinator: "coordinator" });
    expect(body.job.team).not.toHaveProperty("config");
  });

  it("keeps the flowdown answer small", async () => {
    const { text } = await flowdownStatus();
    expect(text.length).toBeLessThan(8_000);
  });
});
