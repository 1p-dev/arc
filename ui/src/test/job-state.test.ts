import { describe, expect, it } from "vitest";

import { deriveJobState } from "@/lib/jobState";
import type { JobSummary } from "@/gateway/jobsApi";

describe("deriveJobState", () => {
  it("treats needsOperatorAt as Needs attention even on a completed row", () => {
    const state = deriveJobState({
      id: "job-attention",
      title: "Attention job",
      status: "completed",
      createdAt: "2026-06-09T10:00:00.000Z",
      updatedAt: "2026-06-09T10:00:00.000Z",
      workspaces: [],
      team: {
        coordinator: { agentId: "coordinator", role: "coordinator", mode: "normal" },
        members: [],
        config: { planApproval: false },
      },
      runs: [],
      orchestrator: {
        needsOperatorAt: "2026-06-09T10:00:00.000Z",
        needsOperatorReason: "Job finished with failed runs; awaiting operator review.",
      },
      counts: {
        tasks: 1,
        tasksDone: 0,
        tasksFailed: 1,
        runs: 1,
        runsActive: 0,
        runsDone: 0,
        runsFailed: 1,
      },
    } satisfies JobSummary);

    expect(state).toMatchObject({
      key: "attention",
      label: "Needs attention",
      tone: "failed",
      title: "Job finished with failed runs; awaiting operator review.",
    });
  });

  // #114: the badge said "Paused" while the team panel showed a live worker.
  // A fresh worker lastActiveAt now outranks the coordinator-only "Paused".
  describe("worker-liveness override (#114)", () => {
    const idleActiveJob = (): JobSummary => ({
      id: "job-worker-live",
      title: "Worker live job",
      status: "active",
      createdAt: "2026-06-09T10:00:00.000Z",
      // Stale coordinator: updatedAt far in the past, no active runs.
      updatedAt: "2026-06-09T10:00:00.000Z",
      workspaces: [],
      team: {
        coordinator: { agentId: "coordinator", role: "coordinator", mode: "normal" },
        members: [],
        config: { planApproval: false },
      },
      runs: [],
      counts: {
        tasks: 1,
        tasksDone: 0,
        tasksFailed: 0,
        runs: 1,
        runsActive: 0,
        runsDone: 0,
        runsFailed: 0,
      },
    });

    it("shows Worker active instead of Paused when a worker session is fresh", () => {
      const state = deriveJobState(idleActiveJob(), {
        workerLastActiveAt: new Date(Date.now() - 30_000).toISOString(),
      });
      expect(state).toMatchObject({ key: "working", label: "Worker active", tone: "running" });
    });

    it("still shows Paused when the worker activity is stale", () => {
      const state = deriveJobState(idleActiveJob(), {
        workerLastActiveAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      });
      expect(state).toMatchObject({ key: "paused", label: "Paused" });
    });

    it("still shows Paused without worker data (jobs list path)", () => {
      expect(deriveJobState(idleActiveJob())).toMatchObject({ key: "paused", label: "Paused" });
    });

    it("does not override terminal or attention states", () => {
      const job = { ...idleActiveJob(), status: "completed" as const };
      const state = deriveJobState(job, {
        workerLastActiveAt: new Date().toISOString(),
      });
      expect(state.key).toBe("completed");
    });
  });
});
