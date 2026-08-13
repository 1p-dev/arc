import type { Job } from "./types.js";

export type SessionInputDeliver = (params: {
  sessionKey: string;
  idempotencyKey: string;
  input: {
    kind: "system";
    type: "job-completion" | "job-cancelled";
    text: string;
    severity: "info";
    data: Record<string, unknown>;
  };
}) => Promise<{
  deliveryId: string;
  status: "queued" | "duplicate" | "processed" | "dropped";
}>;

export type JobCompletionTurnResult = "queued" | "retry" | "skipped" | "abandoned";

export type JobCancellationTurnResult = "queued" | "retry" | "skipped" | "abandoned";

/**
 * The gateway throws `SessionInputTargetNotFoundError` when the target chat has
 * no session record, and that condition is permanent -- a deleted chat never
 * comes back. The throw happens at enqueue time, before the durable queue owns
 * the row, so the queue's own attempt budget and dead-letter never engage; the
 * only retry driver is the orchestrator's 30s sweep. Treating it as retryable
 * therefore means retrying forever (job 60052299 logged 395 warnings in 6h on
 * 2026-08-13). We match on `name` rather than `instanceof` because the plugin
 * cannot import the gateway's internal error class.
 */
function isPermanentDeliveryFailure(error: unknown): boolean {
  return (
    error instanceof Error && error.name === "SessionInputTargetNotFoundError"
  );
}

function abandonReason(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.trim() || "target chat does not exist";
}

/** Reported when the durable queue says it has already seen this callback. */
export type DuplicateCallbackInfo = {
  idempotencyKey: string;
  generation: number;
};

/**
 * Observability seam for a `"duplicate"` receipt.
 *
 * We only reach `deliver()` when the job has no notification stamp, so a
 * duplicate means the queue already holds this exact key while we believe the
 * callback is outstanding. With lifecycle-scoped keys that is legitimate but
 * rare -- a previous attempt queued and the process died before the stamp
 * persisted. It is also the ONLY signal that the key scoping has been bypassed
 * and a callback is being silently swallowed, which is what hid the 2026-08-13
 * data loss for three rounds of live testing. Cheap to log, so log it.
 */
export type DuplicateCallbackReporter = (info: DuplicateCallbackInfo) => void;

function reportDuplicate(
  receiptStatus: string,
  idempotencyKey: string,
  job: Job,
  onDuplicate?: DuplicateCallbackReporter,
): void {
  if (receiptStatus !== "duplicate") return;
  onDuplicate?.({
    idempotencyKey,
    generation: job.orchestrator?.notifyGeneration ?? 0,
  });
}

/**
 * Scope a callback's idempotency key to the job's current lifecycle.
 *
 * Within one lifecycle the key must not change -- that is what makes a retried
 * delivery idempotent. Across lifecycles it must, or the durable queue matches
 * the retained receipt from the previous completion and silently drops the new
 * callback as a duplicate. Generation 0 (never reactivated) keeps the original
 * unsuffixed key so existing jobs and their receipts are untouched.
 */
function lifecycleKey(prefix: string, job: Job): string {
  const generation = job.orchestrator?.notifyGeneration ?? 0;
  return generation > 0 ? `${prefix}:${job.id}:g${generation}` : `${prefix}:${job.id}`;
}

export function buildJobCompletionTurn(job: Job, summary: string) {
  if (!job.createdBySession) return null;
  const jobPath = `/jobs/${job.id}`;
  return {
    sessionKey: job.createdBySession,
    idempotencyKey: lifecycleKey("job-completion", job),
    input: {
      kind: "system" as const,
      type: "job-completion" as const,
      severity: "info" as const,
      text:
        `The delegated job "${job.title}" has finished.\n\n` +
        `Job: ${jobPath}\n` +
        `Summary: ${summary}\n\n` +
        "Brief the operator on the result. If unfinished work was paused for this job, continue it now. " +
        "If the completion was already announced in this conversation, give only a short recap.",
      data: {
        source: "job-orchestrator",
        event: "completed",
        jobId: job.id,
        jobTitle: job.title,
        jobPath,
        summary,
      },
    },
  };
}

export async function queueJobCompletionTurn(params: {
  job: Job;
  summary: string;
  deliver: SessionInputDeliver;
  now?: () => string;
  onDuplicate?: DuplicateCallbackReporter;
}): Promise<JobCompletionTurnResult> {
  if (
    params.job.status !== "completed" ||
    params.job.orchestrator?.completionNotifiedAt ||
    params.job.orchestrator?.completionNotifyAbandonedAt
  ) {
    return "skipped";
  }
  const delivery = buildJobCompletionTurn(params.job, params.summary);
  if (!delivery) return "skipped";

  const now = params.now ?? (() => new Date().toISOString());

  let receipt: Awaited<ReturnType<SessionInputDeliver>>;
  try {
    receipt = await params.deliver(delivery);
  } catch (error) {
    if (!isPermanentDeliveryFailure(error)) throw error;
    params.job.orchestrator = {
      ...params.job.orchestrator,
      completionNotifyAbandonedAt: now(),
      notifyAbandonedReason: abandonReason(error),
    };
    return "abandoned";
  }
  // "dropped" is the only retryable receipt. "duplicate" deliberately counts as
  // success: now that the key is lifecycle-scoped, a duplicate can only mean this
  // lifecycle's callback was already accepted, which is exactly what a retry
  // should observe. Before the scoping it silently meant "deduped against the
  // PREVIOUS completion", and stamping it as notified is what hid the loss.
  if (receipt.status === "dropped") return "retry";
  reportDuplicate(receipt.status, delivery.idempotencyKey, params.job, params.onDuplicate);

  params.job.orchestrator = {
    ...params.job.orchestrator,
    completionNotifiedAt: now(),
  };
  return "queued";
}

export function buildJobCancellationTurn(job: Job, reason: string) {
  if (!job.createdBySession) return null;
  const jobPath = `/jobs/${job.id}`;
  return {
    sessionKey: job.createdBySession,
    idempotencyKey: lifecycleKey("job-cancelled", job),
    input: {
      kind: "system" as const,
      type: "job-cancelled" as const,
      severity: "info" as const,
      text:
        `The delegated job "${job.title}" was cancelled.\n\n` +
        `Job: ${jobPath}\n` +
        `Reason: ${reason}\n\n` +
        "Tell the operator that the job was cancelled and why. If other work was paused for this job, continue it now. " +
        "If the cancellation was already announced in this conversation, give only a short recap.",
      data: {
        source: "job-orchestrator",
        event: "cancelled",
        jobId: job.id,
        jobTitle: job.title,
        jobPath,
        reason,
      },
    },
  };
}

export async function queueJobCancellationTurn(params: {
  job: Job;
  reason: string;
  deliver: SessionInputDeliver;
  now?: () => string;
  onDuplicate?: DuplicateCallbackReporter;
}): Promise<JobCancellationTurnResult> {
  if (
    params.job.status !== "cancelled" ||
    params.job.orchestrator?.cancellationNotifiedAt ||
    params.job.orchestrator?.cancellationNotifyAbandonedAt
  ) {
    return "skipped";
  }
  const delivery = buildJobCancellationTurn(params.job, params.reason);
  if (!delivery) return "skipped";

  const now = params.now ?? (() => new Date().toISOString());

  let receipt: Awaited<ReturnType<SessionInputDeliver>>;
  try {
    receipt = await params.deliver(delivery);
  } catch (error) {
    if (!isPermanentDeliveryFailure(error)) throw error;
    params.job.orchestrator = {
      ...params.job.orchestrator,
      cancellationReason: params.reason,
      cancellationNotifyAbandonedAt: now(),
      notifyAbandonedReason: abandonReason(error),
    };
    return "abandoned";
  }
  // "dropped" is the only retryable receipt. "duplicate" deliberately counts as
  // success: now that the key is lifecycle-scoped, a duplicate can only mean this
  // lifecycle's callback was already accepted, which is exactly what a retry
  // should observe. Before the scoping it silently meant "deduped against the
  // PREVIOUS completion", and stamping it as notified is what hid the loss.
  if (receipt.status === "dropped") return "retry";
  reportDuplicate(receipt.status, delivery.idempotencyKey, params.job, params.onDuplicate);

  params.job.orchestrator = {
    ...params.job.orchestrator,
    cancellationReason: params.reason,
    cancellationNotifiedAt: now(),
  };
  return "queued";
}
