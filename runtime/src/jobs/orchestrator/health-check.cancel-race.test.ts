/**
 * A job cancelled while a dirty-terminal sweep holds an old snapshot must stay
 * cancelled.
 *
 * `checkJob` receives the sweep-start `Job` snapshot and, when all runs and
 * tasks are terminal with failures, awaits `alertOperator` and
 * `bubbleAttentionToCaller` (which prompts the operator to retry, close, or
 * cancel) before writing the attention stamps back with an unlocked whole-row
 * `saveJob(job)`. If the operator cancels during that window, the stale
 * `status: "active"` snapshot overwrites `status: "cancelled"` and wipes
 * `cancellationReason`.
 */
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import type { PluginLogger } from "../../plugins/types.js";
import { cancelJob } from "../lifecycle/cancel.js";
import { getJob, saveJob } from "../store/jobs.js";
import { saveRuns } from "../store/runs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, mkTask, T0 } from "../store/store-test-support.js";
import { saveTasks } from "../store/tasks.js";
import { checkJob } from "./health-check.js";
import { clearJobLocksForTests } from "./job-mutex.js";
import type { SubagentRun } from "./timings.js";

const JOB_ID = "job-dirty-cancel-race";
const RUN_ID = "run-dirty-cancel-race";
const TASK_ID = "task-dirty-cancel-race";
const OPERATOR_SESSION = "agent:main:webchat:cancel-race";
const CANCEL_REASON = "Operator cancelled while dirty-terminal attention was in flight.";
const NOW = new Date("2026-09-13T11:19:49.000Z");

let tmpDir: string | undefined;

beforeEach(() => {
  clearJobLocksForTests();
  tmpDir = makeTempStoreDir("health-check-cancel-race");
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  clearJobLocksForTests();
  dropTempStore(tmpDir);
  tmpDir = undefined;
});

describe("checkJob dirty-terminal parking vs concurrent cancellation", () => {
  it("does not resurrect a job cancelled while dirty-terminal parking holds an old snapshot", async () => {
    await saveJob(
      mkJob(JOB_ID, {
        title: "Failing rollout",
        status: "active",
        runs: [RUN_ID],
        createdBySession: OPERATOR_SESSION,
      }),
    );
    await saveRuns(JOB_ID, [
      mkRun(RUN_ID, JOB_ID, {
        status: "done",
        tasks: [TASK_ID],
        coordinatorSessionKey: `agent:coord:subagent:job-${JOB_ID}-${RUN_ID}`,
      }),
    ]);
    await saveTasks(JOB_ID, [
      mkTask(TASK_ID, JOB_ID, {
        runId: RUN_ID,
        status: "failed",
        completedAt: T0,
      }),
    ]);

    const baseLogger: PluginLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const log = createTaggedLogger(baseLogger, "orch");

    // Snapshot captured at sweep start, matching `listJobsForOrchestratorSweep()`.
    const snapshot = await getJob(JOB_ID);
    if (!snapshot) {
      throw new Error(`Expected seeded job ${JOB_ID} to exist.`);
    }

    // Operator cancels while `checkJob` awaits `bubbleAttentionToCaller` -> `subagentRun`,
    // before its unlocked whole-row `saveJob(job)` commits the dirty-terminal stamps.
    const subagentRun = vi.fn<SubagentRun>(async () => {
      const outcome = await cancelJob({ jobId: JOB_ID, reason: CANCEL_REASON });
      expect(outcome.status, "cancellation must succeed while the sweep is in flight").toBe("ok");
      expect((await getJob(JOB_ID))?.status, "store must record cancelled before the sweep resumes").toBe("cancelled");
      return { runId: "bubble-run-1" };
    });

    await checkJob(snapshot, log, subagentRun);

    expect(subagentRun).toHaveBeenCalledTimes(1);
    const stored = await getJob(JOB_ID);
    expect(
      stored?.status,
      "cancelled job was resurrected to active by stale unlocked saveJob in checkJob dirty-terminal parking",
    ).toBe("cancelled");
    expect(
      stored?.orchestrator?.cancellationReason,
      "cancellationReason was erased by stale unlocked saveJob in checkJob dirty-terminal parking",
    ).toBe(CANCEL_REASON);
    expect(
      stored?.orchestrator?.needsOperatorAt,
      "stale dirty-terminal attention was stamped onto an already-cancelled job",
    ).toBeUndefined();
  });
});
