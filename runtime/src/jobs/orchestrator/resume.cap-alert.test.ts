import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job } from "../../orchestration/types.js";

const store = new Map<string, Job>();
const alertOperator = vi.fn(async (_job: Job, _message: string) => {});
const bubbleAttentionToCaller = vi.fn(async () => true);
// What the liveness judgement answers (#722 points 2 and 3); the judgement
// itself is proved in live-work.test.ts.
const liveWork = { answer: { live: false } as { live: false } | { live: true; reason: string } };

vi.mock("../store/jobs.js", () => ({
  getJob: async (id: string) => {
    const job = store.get(id);
    return job ? structuredClone(job) : null;
  },
  saveJob: async (job: Job) => {
    store.set(job.id, structuredClone(job));
  },
}));
vi.mock("../store/runs.js", () => ({ listRuns: async () => [] }));
vi.mock("../store/tasks.js", () => ({ listTasks: async () => [] }));
vi.mock("./resource-governor.js", () => ({ governorCheck: async () => null }));
vi.mock("./provider-capacity.js", () => ({
  providerCapacityHold: async () => null,
  chainCapacityHold: async () => null,
}));
vi.mock("./task-recovery.js", () => ({ parkResumeWithNoRunnableRun: vi.fn() }));
vi.mock("./live-work.js", () => ({ detectLiveWork: () => liveWork.answer }));
vi.mock("./attention.js", () => ({
  alertOperator,
  bubbleAttentionToCaller,
  clearCompletedResumeAttention: vi.fn(async () => {}),
  syncJobSnapshot: (target: Job, source: Job) => Object.assign(target, structuredClone(source)),
}));

const { resumeJob } = await import("./resume.js");

const logged = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const log = logged as unknown as TaggedLogger;
const subagentRun = vi.fn(async () => ({ runId: "run-1" }));

function cappedJob(): Job {
  return {
    id: "job-722",
    title: "Nightly digest",
    status: "active",
    createdAt: "2026-09-11T10:00:00.000Z",
    updatedAt: "2026-09-11T10:00:00.000Z",
    team: { coordinator: { agentId: "main" }, config: { maxResumeAttempts: 0 } },
    orchestrator: { needsResume: true, needsResumeReason: "worker ended", resumeAttempts: 0 },
  } as unknown as Job;
}

describe("resume cap attention (#722)", () => {
  beforeEach(() => {
    store.clear();
    alertOperator.mockClear();
    bubbleAttentionToCaller.mockClear();
    bubbleAttentionToCaller.mockResolvedValue(true);
    liveWork.answer = { live: false };
    logged.info.mockClear();
    logged.warn.mockClear();
    store.set("job-722", cappedJob());
  });

  it("alerts and bubbles once when the tick and the health check resume together", async () => {
    // Each caller carries its own in-memory snapshot, the way the orchestrator
    // tick and job.healthCheck do; neither snapshot has a stamp.
    await Promise.all([
      resumeJob(cappedJob(), subagentRun, log),
      resumeJob(cappedJob(), subagentRun, log),
      resumeJob(cappedJob(), subagentRun, log),
    ]);

    expect(alertOperator).toHaveBeenCalledTimes(1);
    expect(bubbleAttentionToCaller).toHaveBeenCalledTimes(1);
    const stored = store.get("job-722")!;
    expect(stored.orchestrator?.needsResume).toBe(false);
    expect(stored.orchestrator?.needsOperatorAt).toBeTruthy();
    expect(stored.orchestrator?.operatorAlertedAt).toBeTruthy();
    expect(stored.orchestrator?.operatorBubbleAt).toBeTruthy();
  });

  it("sends nothing again on a later pass once the stamps are stored", async () => {
    await resumeJob(cappedJob(), subagentRun, log);
    await resumeJob(cappedJob(), subagentRun, log);
    expect(alertOperator).toHaveBeenCalledTimes(1);
    expect(bubbleAttentionToCaller).toHaveBeenCalledTimes(1);
  });

  it("stands the request down instead of flagging the operator while a worker is live (point 2)", async () => {
    liveWork.answer = { live: true, reason: "worker a40798d9 is running on task 390758c7" };

    expect(await resumeJob(cappedJob(), subagentRun, log)).toBe(false);

    expect(alertOperator).not.toHaveBeenCalled();
    expect(bubbleAttentionToCaller).not.toHaveBeenCalled();
    const stored = store.get("job-722")!;
    expect(stored.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(stored.orchestrator?.operatorAlertedAt).toBeUndefined();
    expect(stored.orchestrator?.bailedOutAt).toBeUndefined();
    // The premature request is cleared, so the tick stops re-asking; the next
    // sweep re-detects whatever is outstanding once the worker ends.
    expect(stored.orchestrator?.needsResume).toBe(false);
    expect(logged.info).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "resume-cap-deferred-live-work", job: "job-722" }),
      expect.stringContaining("worker a40798d9 is running"),
    );
    expect(logged.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ evt: "resume-blocked-by-cap" }),
      expect.anything(),
    );
  });

  it("raises nothing beside an open operator question (point 3)", async () => {
    const parked = cappedJob();
    parked.orchestrator = {
      ...parked.orchestrator,
      pendingReview: {
        summary: "Which list?",
        questions: ["list_main or a new one?"],
        requestedAt: "2026-09-11T10:01:00.000Z",
      },
    } as Job["orchestrator"];
    store.set("job-722", parked);

    expect(await resumeJob(cappedJob(), subagentRun, log)).toBe(false);

    expect(alertOperator).not.toHaveBeenCalled();
    expect(bubbleAttentionToCaller).not.toHaveBeenCalled();
    const stored = store.get("job-722")!;
    expect(stored.orchestrator?.pendingReview).toBeTruthy();
    expect(stored.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(stored.orchestrator?.needsResume).toBe(false);
    expect(logged.info).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "resume-cap-deferred-pending-review", job: "job-722" }),
      expect.any(String),
    );
  });

  it("gives the bubble claim back when the bubble could not be delivered", async () => {
    bubbleAttentionToCaller.mockResolvedValueOnce(false);
    await resumeJob(cappedJob(), subagentRun, log);
    expect(store.get("job-722")!.orchestrator?.operatorBubbleAt).toBeUndefined();

    await resumeJob(cappedJob(), subagentRun, log);
    expect(bubbleAttentionToCaller).toHaveBeenCalledTimes(2);
    expect(alertOperator).toHaveBeenCalledTimes(1);
    expect(store.get("job-722")!.orchestrator?.operatorBubbleAt).toBeTruthy();
  });
});
