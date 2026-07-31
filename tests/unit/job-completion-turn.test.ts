import { describe, expect, it, vi } from "vitest";

import {
  buildJobCancellationTurn,
  buildJobCompletionTurn,
  queueJobCancellationTurn,
  queueJobCompletionTurn,
} from "../../plugin/src/job-completion-turn.js";
import type { Job } from "../../plugin/src/types.js";

function completedJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-123",
    title: "Example job",
    description: "Produce the requested result.",
    status: "completed",
    createdAt: "2026-07-24T12:00:00.000Z",
    updatedAt: "2026-07-24T12:05:00.000Z",
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members: [],
      config: { planApproval: false, requirePlanning: false },
    },
    runs: [],
    createdBySession: "agent:origin:aa:operator-chat",
    ...overrides,
  };
}

function cancelledJob(overrides: Partial<Job> = {}): Job {
  return completedJob({ status: "cancelled", ...overrides });
}

describe("job completion session input", () => {
  it("builds a typed callback for the durable per-chat queue", () => {
    const delivery = buildJobCompletionTurn(completedJob(), "Completed successfully.");

    expect(delivery).toMatchObject({
      sessionKey: "agent:origin:aa:operator-chat",
      idempotencyKey: "job-completion:job-123",
      input: {
        kind: "system",
        type: "job-completion",
        severity: "info",
        data: {
          event: "completed",
          jobId: "job-123",
          jobTitle: "Example job",
          jobPath: "/jobs/job-123",
          summary: "Completed successfully.",
        },
      },
    });
    expect(delivery?.input.text).toContain("Brief the operator");
  });

  it("marks the completion notified only after the queue accepts it", async () => {
    const job = completedJob();
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });

    await expect(
      queueJobCompletionTurn({
        job,
        summary: "Done.",
        deliver,
        now: () => "2026-07-24T12:06:00.000Z",
      }),
    ).resolves.toBe("queued");

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "job-completion:job-123" }),
    );
    expect(job.orchestrator?.completionNotifiedAt).toBe("2026-07-24T12:06:00.000Z");
  });

  it("leaves a dropped callback eligible for the next orchestrator tick", async () => {
    const job = completedJob();
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-1", status: "dropped" });

    await expect(
      queueJobCompletionTurn({ job, summary: "Done.", deliver }),
    ).resolves.toBe("retry");
    expect(job.orchestrator?.completionNotifiedAt).toBeUndefined();
  });

  it("builds a typed cancellation callback for the originating chat", () => {
    const delivery = buildJobCancellationTurn(cancelledJob(), "Stopped by the operator.");

    expect(delivery).toMatchObject({
      sessionKey: "agent:origin:aa:operator-chat",
      idempotencyKey: "job-cancelled:job-123",
      input: {
        kind: "system",
        type: "job-cancelled",
        severity: "info",
        data: {
          event: "cancelled",
          jobId: "job-123",
          jobTitle: "Example job",
          jobPath: "/jobs/job-123",
          reason: "Stopped by the operator.",
        },
      },
    });
    expect(delivery?.input.text).toContain("Tell the operator");
  });

  it("marks cancellation notified only after the queue accepts it", async () => {
    const job = cancelledJob();
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-2", status: "queued" });

    await expect(
      queueJobCancellationTurn({
        job,
        reason: "Stopped by the operator.",
        deliver,
        now: () => "2026-07-24T12:07:00.000Z",
      }),
    ).resolves.toBe("queued");

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "job-cancelled:job-123" }),
    );
    expect(job.orchestrator).toMatchObject({
      cancellationReason: "Stopped by the operator.",
      cancellationNotifiedAt: "2026-07-24T12:07:00.000Z",
    });
  });

  it("leaves a dropped cancellation eligible for the next orchestrator tick", async () => {
    const job = cancelledJob();
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-2", status: "dropped" });

    await expect(
      queueJobCancellationTurn({
        job,
        reason: "Stopped by the operator.",
        deliver,
      }),
    ).resolves.toBe("retry");
    expect(job.orchestrator?.cancellationNotifiedAt).toBeUndefined();
  });
});
