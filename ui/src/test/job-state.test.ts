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
});
