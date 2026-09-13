import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job } from "../../orchestration/types.js";

const store = new Map<string, Job>();
const alertOperator = vi.fn(async (_job: Job, _message: string) => {});
const bubbleAttentionToCaller = vi.fn(async () => true);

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
vi.mock("./attention.js", () => ({
  alertOperator,
  bubbleAttentionToCaller,
  clearCompletedResumeAttention: vi.fn(async () => {}),
  syncJobSnapshot: (target: Job, source: Job) => Object.assign(target, structuredClone(source)),
}));

const { resumeJob } = await import("./resume.js");

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as TaggedLogger;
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
