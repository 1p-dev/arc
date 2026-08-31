import { describe, expect, it, vi } from "vitest";

import {
  buildJobCancellationTurn,
  buildJobCompletionTurn,
  queueJobCancellationTurn,
  queueJobCompletionTurn,
} from "../../easyclaw/src/jobs/orchestrator/completion-turn.js";
import { clearTerminalNotifications } from "../../easyclaw/src/jobs/model/safety.js";
import type { Job } from "../../easyclaw/src/orchestration/types.js";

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

/**
 * Shaped like the gateway's `SessionInputTargetNotFoundError`. The plugin cannot
 * import that class, so the permanent-failure check keys off `name` -- this
 * fixture is deliberately a plain Error carrying that name, which is exactly
 * what the check has to recognise.
 */
function targetNotFound(): Error {
  const error = new Error("target chat does not exist");
  error.name = "SessionInputTargetNotFoundError";
  return error;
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

  it("abandons the completion callback when the target chat is permanently gone", async () => {
    const job = completedJob();
    const deliver = vi.fn().mockRejectedValue(targetNotFound());

    await expect(
      queueJobCompletionTurn({
        job,
        summary: "Done.",
        deliver,
        now: () => "2026-08-13T10:00:00.000Z",
      }),
    ).resolves.toBe("abandoned");

    expect(job.orchestrator?.completionNotifyAbandonedAt).toBe("2026-08-13T10:00:00.000Z");
    expect(job.orchestrator?.notifyAbandonedReason).toBe("target chat does not exist");
    // Never claim a delivery that did not happen.
    expect(job.orchestrator?.completionNotifiedAt).toBeUndefined();
  });

  it("does not re-attempt a completion callback it already abandoned", async () => {
    const job = completedJob({
      orchestrator: { completionNotifyAbandonedAt: "2026-08-13T10:00:00.000Z" },
    });
    const deliver = vi.fn();

    await expect(
      queueJobCompletionTurn({ job, summary: "Done.", deliver }),
    ).resolves.toBe("skipped");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("still propagates a transient delivery error so the sweep retries it", async () => {
    const job = completedJob();
    const deliver = vi.fn().mockRejectedValue(new Error("gateway busy"));

    await expect(
      queueJobCompletionTurn({ job, summary: "Done.", deliver }),
    ).rejects.toThrow("gateway busy");
    expect(job.orchestrator?.completionNotifyAbandonedAt).toBeUndefined();
    expect(job.orchestrator?.completionNotifiedAt).toBeUndefined();
  });

  it("abandons the cancellation callback when the target chat is permanently gone", async () => {
    const job = cancelledJob();
    const deliver = vi.fn().mockRejectedValue(targetNotFound());

    await expect(
      queueJobCancellationTurn({
        job,
        reason: "Stopped by the operator.",
        deliver,
        now: () => "2026-08-13T10:00:00.000Z",
      }),
    ).resolves.toBe("abandoned");

    expect(job.orchestrator).toMatchObject({
      cancellationReason: "Stopped by the operator.",
      cancellationNotifyAbandonedAt: "2026-08-13T10:00:00.000Z",
      notifyAbandonedReason: "target chat does not exist",
    });
    expect(job.orchestrator?.cancellationNotifiedAt).toBeUndefined();
  });

  it("does not re-attempt a cancellation callback it already abandoned", async () => {
    const job = cancelledJob({
      orchestrator: { cancellationNotifyAbandonedAt: "2026-08-13T10:00:00.000Z" },
    });
    const deliver = vi.fn();

    await expect(
      queueJobCancellationTurn({ job, reason: "Stopped.", deliver }),
    ).resolves.toBe("skipped");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("scopes the idempotency key to the lifecycle so a resumed job is not deduped", () => {
    // Live regression, job 9599bdc9 on 2026-08-13: the second completion reused
    // the key `job-completion:<id>`, matched the 90-day receipt from the first
    // completion, and was discarded as a duplicate. The stamp said "notified";
    // the chat got nothing.
    const first = buildJobCompletionTurn(completedJob(), "First pass.");
    expect(first?.idempotencyKey).toBe("job-completion:job-123");

    const resumed = buildJobCompletionTurn(
      completedJob({ orchestrator: { notifyGeneration: 1 } }),
      "Second pass.",
    );
    expect(resumed?.idempotencyKey).toBe("job-completion:job-123:g1");
    expect(resumed?.idempotencyKey).not.toBe(first?.idempotencyKey);

    // Cancellation side gets the same treatment.
    expect(
      buildJobCancellationTurn(cancelledJob({ orchestrator: { notifyGeneration: 2 } }), "Stopped.")
        ?.idempotencyKey,
    ).toBe("job-cancelled:job-123:g2");
  });

  it("bumps the notify generation on every reactivation", () => {
    expect(clearTerminalNotifications(undefined).notifyGeneration).toBe(1);
    expect(clearTerminalNotifications({ notifyGeneration: 1 }).notifyGeneration).toBe(2);
    expect(
      clearTerminalNotifications({ completionNotifiedAt: "x" }).completionNotifiedAt,
    ).toBeUndefined();
  });

  it("reports a retained-receipt hit, which is how the 2026-08-13 loss presented", async () => {
    // The gateway has two dedup paths and they return DIFFERENT values. A
    // retained receipt replays its original outcome verbatim, so the real
    // failure came back as "processed", not "duplicate". A tripwire watching
    // only for "duplicate" would have missed the actual bug entirely.
    const job = completedJob({ orchestrator: { notifyGeneration: 2 } });
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "d-8", status: "processed" });
    const onDuplicate = vi.fn();

    await expect(
      queueJobCompletionTurn({ job, summary: "Done.", deliver, onDuplicate }),
    ).resolves.toBe("queued");

    expect(onDuplicate).toHaveBeenCalledWith({
      idempotencyKey: "job-completion:job-123:g2",
      generation: 2,
      receiptStatus: "processed",
    });
  });

  it("reports a pending-queue duplicate without changing the outcome", async () => {
    const job = completedJob({ orchestrator: { notifyGeneration: 2 } });
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "d-9", status: "duplicate" });
    const onDuplicate = vi.fn();

    await expect(
      queueJobCompletionTurn({ job, summary: "Done.", deliver, onDuplicate }),
    ).resolves.toBe("queued");

    expect(onDuplicate).toHaveBeenCalledWith({
      idempotencyKey: "job-completion:job-123:g2",
      generation: 2,
      receiptStatus: "duplicate",
    });
    expect(job.orchestrator?.completionNotifiedAt).toBeDefined();
  });

  it("stays silent when the queue accepts the callback normally", async () => {
    const onDuplicate = vi.fn();
    await queueJobCompletionTurn({
      job: completedJob(),
      summary: "Done.",
      deliver: vi.fn().mockResolvedValue({ deliveryId: "d-10", status: "queued" }),
      onDuplicate,
    });
    expect(onDuplicate).not.toHaveBeenCalled();
  });

  it("notifies again after a reactivated job reaches a second completion", async () => {
    // Live regression, job 9599bdc9 on 2026-08-13: completed and notified, then
    // resumed to add more work. The stale stamp silently suppressed the second
    // completion callback, so the operator was never told it finished again.
    const job = completedJob({
      orchestrator: { completionNotifiedAt: "2026-08-13T10:59:07.177Z" },
    });

    job.orchestrator = clearTerminalNotifications(job.orchestrator);

    const deliver = vi.fn().mockResolvedValue({ deliveryId: "d-2", status: "queued" });
    await expect(
      queueJobCompletionTurn({
        job,
        summary: "Fourth haiku added.",
        deliver,
        now: () => "2026-08-13T11:30:00.000Z",
      }),
    ).resolves.toBe("queued");

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(job.orchestrator?.completionNotifiedAt).toBe("2026-08-13T11:30:00.000Z");
  });

  it("re-tests delivery after reactivation even if the callback was abandoned", async () => {
    const job = completedJob({
      orchestrator: {
        completionNotifyAbandonedAt: "2026-08-13T10:48:39.695Z",
        notifyAbandonedReason: "target chat does not exist",
      },
    });

    job.orchestrator = clearTerminalNotifications(job.orchestrator);
    expect(job.orchestrator?.completionNotifyAbandonedAt).toBeUndefined();
    expect(job.orchestrator?.notifyAbandonedReason).toBeUndefined();

    const deliver = vi.fn().mockResolvedValue({ deliveryId: "d-3", status: "queued" });
    await expect(
      queueJobCompletionTurn({ job, summary: "Done.", deliver }),
    ).resolves.toBe("queued");
    expect(deliver).toHaveBeenCalledTimes(1);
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
