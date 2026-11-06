/**
 * The attention bubble a deleted job must not send.
 *
 * `[[e:job-needs-input]]` is a card offering the operator three actions --
 * job_resume, job_close, job_cancel -- every one of which fails on a job that
 * no longer exists. The 0.3.212 shakedown of tenant-1a2b3c4e watched exactly that
 * card arrive after a `job_delete` (private-repo/1p/plans/job-stale-events/PLAN.md).
 *
 * This dispatch has no durable queue behind it: `subagentRun` returns as soon
 * as the run is ACCEPTED, and the turn then waits as an opaque task in the
 * target chat's in-process lane, where `deleteJob` cannot reach it. Not sending
 * it is therefore the only point at which it can be stopped, and the tick that
 * decides to send holds a snapshot that may be a whole sweep old.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { deleteJob, saveJob } from "../store/jobs.js";
import { mkJob } from "../store/store-test-support.js";
import { bubbleAttentionToCaller } from "./attention.js";

const OPERATOR = "agent:main:aa:operator-chat";

const base = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const log = createTaggedLogger(base as never, "orch");

const opts = {
  headline: "The coordinator could not be resumed.",
  reason: "Resume budget exhausted.",
  recommendedActions: ["retry", "close", "cancel"],
};

beforeEach(() => {
  vi.clearAllMocks();
  setOrchestrationDbPathForTests(":memory:");
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
});

describe("bubbleAttentionToCaller", () => {
  it("bubbles for a job that still exists", async () => {
    const job = mkJob("job-live", { operatorSession: OPERATOR });
    await saveJob(job);
    const subagentRun = vi.fn(async (_params: { sessionKey: string; message: string }) => ({ runId: "run-1" }));

    await expect(bubbleAttentionToCaller(job, subagentRun, opts, log)).resolves.toBe(true);

    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect(subagentRun.mock.calls[0]?.[0]).toMatchObject({ sessionKey: OPERATOR });
    expect(String(subagentRun.mock.calls[0]?.[0]?.message)).toContain("[[e:job-needs-input]]");
  });

  it("does not bubble for a job deleted since the snapshot was taken", async () => {
    const snapshot = mkJob("job-gone", { operatorSession: OPERATOR });
    await saveJob(snapshot);
    await deleteJob("job-gone");
    const subagentRun = vi.fn(async (_params: { sessionKey: string; message: string }) => ({ runId: "run-2" }));

    // The caller still holds the job it read before the delete: that is the
    // whole of the defect, and the only thing the gate has to work from.
    await expect(bubbleAttentionToCaller(snapshot, subagentRun, opts, log)).resolves.toBe(false);

    expect(subagentRun).not.toHaveBeenCalled();
    expect(base.info).toHaveBeenCalledWith(expect.stringContaining("attention-bubble-skipped-deleted"));
  });
});
