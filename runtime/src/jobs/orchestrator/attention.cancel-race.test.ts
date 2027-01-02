/**
 * `reconcileResumeAttention` must stop and return `false` without mutating
 * the caller's in-memory snapshot or logging `resume-attention-superseded`
 * when the job is cancelled before `saveJob` lands.
 *
 * `cancelJob` runs unlocked, so a cancellation can commit while
 * `reconcileResumeAttention` awaits `listTasks` / `listActivities`. When
 * `saveJob(currentJob)` drops the stale `active` save and returns `false`,
 * `reconcileResumeAttention` must stop there so `checkJob` does not carry on
 * treating the ended job as active.
 */
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { cancelJob } from "../lifecycle/cancel.js";
import { getJob, saveJob } from "../store/jobs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkTask } from "../store/store-test-support.js";
import { saveTasks } from "../store/tasks.js";
import { reconcileResumeAttention } from "./attention.js";
import { clearJobLocksForTests } from "./job-mutex.js";

const hookState = vi.hoisted(() => ({
  onListActivities: undefined as undefined | (() => Promise<void>),
}));

vi.mock("../store/activities.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store/activities.js")>();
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

const JOB_ID = "job-attention-cancel-race";
const CANCEL_REASON = "Operator cancelled while resume attention was reconciling.";
const ATTENTION_AT = "2026-09-13T12:00:00.000Z";
const AFTER_ATTENTION = "2026-09-13T12:02:00.000Z";
const NOW = new Date("2026-09-13T12:05:00.000Z");

let tmpDir: string | undefined;

beforeEach(() => {
  clearJobLocksForTests();
  hookState.onListActivities = undefined;
  tmpDir = makeTempStoreDir("attention-cancel-race");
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

describe("reconcileResumeAttention cancellation race", () => {
  it("returns false without syncing the caller snapshot or logging when cancelled before saveJob", async () => {
    const seeded = mkJob(JOB_ID, {
      updatedAt: ATTENTION_AT,
      orchestrator: {
        resumeAttempts: 3,
        needsOperatorAt: ATTENTION_AT,
        needsOperatorReason: "Resume blocked by maxResumeAttempts=3.",
        bailedOutAt: ATTENTION_AT,
      },
    });
    await saveJob(seeded);
    await saveTasks(JOB_ID, [
      mkTask("task-live", JOB_ID, {
        status: "claimed",
        createdAt: AFTER_ATTENTION,
      }),
    ]);

    const snapshot = await getJob(JOB_ID);
    if (!snapshot) {
      throw new Error("Expected seeded job to exist.");
    }

    hookState.onListActivities = async () => {
      const outcome = await cancelJob({ jobId: JOB_ID, reason: CANCEL_REASON });
      expect(outcome.status, "cancelling the job during attention reconciliation must succeed").toBe("ok");
    };

    const base = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const log = createTaggedLogger(base as never, "orch");

    const reconciled = await reconcileResumeAttention(snapshot, log);

    expect(reconciled, "dropped save must return false so checkJob stops").toBe(false);
    expect(snapshot.orchestrator?.needsOperatorAt).toBe(ATTENTION_AT);
    expect(snapshot.orchestrator?.bailedOutAt).toBe(ATTENTION_AT);
    expect(snapshot.updatedAt).toBe(ATTENTION_AT);
    expect(base.info).not.toHaveBeenCalled();

    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.orchestrator?.cancellationReason).toBe(CANCEL_REASON);
  });
});
