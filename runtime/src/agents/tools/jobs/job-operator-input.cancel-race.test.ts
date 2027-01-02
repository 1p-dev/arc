/**
 * `job_request_input` must not deliver an operator question and must return a
 * coded refusal (`invalid_status`) when the job ends while the tool waits
 * before `saveJob`.
 *
 * On a Flowdown compile job, `job_request_input` verifies emergent evidence by
 * awaiting `listRuns`, `listActivities`, and `listTasks`. Because `cancelJob`
 * runs unlocked, a cancellation can commit during that await; when `saveJob`
 * drops the stale `active` write and returns `false`, `job_request_input` must
 * skip `subagentRun` and tell the agent the job has ended.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueFlowdownJobDispatchPermit } from "../../../flowdown/builds/dispatch-permit-registry.js";
import { cancelJob } from "../../../jobs/lifecycle/cancel.js";
import { clearJobLocksForTests } from "../../../jobs/orchestrator/job-mutex.js";
import { appendActivity } from "../../../jobs/store/activities.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { saveRuns } from "../../../jobs/store/runs.js";
import {
  dropTempStore,
  makeTempStoreDir,
  mkActivity,
  mkJob,
  mkRun,
  mkTask,
} from "../../../jobs/store/store-test-support.js";
import { saveTasks } from "../../../jobs/store/tasks.js";
import type { FlowdownCompileWorkflow } from "../../../orchestration/types.js";
import { closePlayerOneDb } from "../../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { readToolResultRefusalCode } from "../tool-refusal.js";
import { createJobRequestInputTool } from "./job-operator-input.js";

const hookState = vi.hoisted(() => ({
  onListActivities: undefined as undefined | (() => Promise<void>),
}));

vi.mock("../../../jobs/store/activities.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../jobs/store/activities.js")>();
  return {
    ...actual,
    listActivities: async (jobId: string, base?: string) => {
      const activities = await actual.listActivities(jobId, base);
      if (hookState.onListActivities) {
        const hook = hookState.onListActivities;
        hookState.onListActivities = undefined;
        await hook();
      }
      return activities;
    },
  };
});

const JOB_ID = "job-request-input-cancel-race";
const RUN_ID = "run-request-input-1";
const TASK_ID = "task-request-input-1";
const ACTIVITY_ID = "act-emergent-1";
const OPERATOR_CHAT = "agent:main:aa:operator-chat";
const COORD_SESSION = `agent:coord:subagent:job-${JOB_ID}-${RUN_ID}`;
const CANCEL_REASON = "Operator cancelled while coordinator was preparing a question.";
const VERIFIED_AT = "2026-09-13T12:00:00.000Z";
const DISCOVERY_AT = "2026-09-13T12:02:00.000Z";
const NOW = new Date("2026-09-13T12:05:00.000Z");

let tmpDir: string | undefined;

function buildFlowdownWorkflow(flowPath: string, workspaceId: string): FlowdownCompileWorkflow {
  const sourceHash = "a".repeat(64);
  const reviewHash = "b".repeat(64);
  const capabilityReportDigest = "c".repeat(64);
  const dispatchPermit = issueFlowdownJobDispatchPermit({
    sourceHash,
    reviewHash,
    capabilityReportDigest,
    externalIngress: false,
    readinessReportId: null,
    flowPath,
    workspaceId,
  });
  return {
    kind: "flowdown-compile",
    operation: "compile",
    flowPath,
    workspaceId,
    operatorPreflight: {
      version: 1,
      sourceHash,
      reviewHash,
      token: "preflight-token-fixture", // secret-scan-ok: test fixture string, not a credential.
    },
    dispatchPermit,
    verification: {
      version: 1,
      operation: "compile",
      baseBuildId: null,
      verifiedAt: VERIFIED_AT,
      sourceHash,
      reviewHash,
      capabilityReportDigest,
      externalIngress: false,
      readinessRequired: false,
      readinessReportId: null,
      ingressContractDigest: null,
      flowPath,
      workspaceId,
      complexity: {
        version: 1,
        mode: "simple",
        reason: null,
        signals: [],
      },
    },
  };
}

beforeEach(() => {
  clearJobLocksForTests();
  hookState.onListActivities = undefined;
  tmpDir = makeTempStoreDir("job-request-input-cancel-race");
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  hookState.onListActivities = undefined;
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  clearJobLocksForTests();
  dropTempStore(tmpDir);
  tmpDir = undefined;
});

describe("job_request_input cancellation race", () => {
  it("refuses as invalid_status and sends no question to the owner when cancelled before saveJob", async () => {
    if (!tmpDir) {
      throw new Error("Expected tmpDir to be set.");
    }
    const flowPath = path.join(tmpDir, "FLOW.md");
    fs.writeFileSync(flowPath, "# Flow\n", "utf8");

    await saveJob(
      mkJob(JOB_ID, {
        createdBySession: OPERATOR_CHAT,
        runs: [RUN_ID],
        team: {
          coordinator: { agentId: "coord", role: "coordinator", mode: "normal" },
          members: [],
          config: {
            planApproval: false,
            workflow: buildFlowdownWorkflow(flowPath, "ws-1"),
          },
        },
      }),
    );
    await saveRuns(JOB_ID, [mkRun(RUN_ID, JOB_ID, { status: "active", coordinatorSessionKey: COORD_SESSION })]);
    await saveTasks(JOB_ID, [mkTask(TASK_ID, JOB_ID, { runId: RUN_ID, status: "claimed" })]);
    await appendActivity(
      JOB_ID,
      mkActivity(ACTIVITY_ID, JOB_ID, TASK_ID, {
        kind: "log",
        agent: "coord",
        sessionKey: COORD_SESSION,
        message: "Found a recipient choice that only the operator can make.",
        timestamp: DISCOVERY_AT,
      }),
    );

    hookState.onListActivities = async () => {
      const outcome = await cancelJob({ jobId: JOB_ID, reason: CANCEL_REASON });
      expect(outcome.status, "cancelling the job during emergent-evidence check must succeed").toBe("ok");
    };

    const subagentRun = vi.fn(async () => ({ runId: "delivery-1" }));
    const tool = createJobRequestInputTool(subagentRun, {
      agentId: "coord",
      sessionKey: COORD_SESSION,
    });

    const result = await tool.execute("call-1", {
      jobId: JOB_ID,
      summary: "Need recipient choice.",
      questions: ["Use list A or list B?"],
      emergentEvidence: { activityId: ACTIVITY_ID },
    });
    const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;

    expect(payload).toMatchObject({
      status: "error",
      error: "invalid_status",
      message: expect.stringMatching(/ended/i),
    });
    expect(readToolResultRefusalCode(result), "ended-job refusal must read as a refusal, not a fault").toBe(
      "invalid_status",
    );
    expect(subagentRun, "cancelled job must not send an operator question").not.toHaveBeenCalled();

    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.orchestrator?.cancellationReason).toBe(CANCEL_REASON);
    expect(stored?.orchestrator?.pendingReview).toBeUndefined();
  });
});
