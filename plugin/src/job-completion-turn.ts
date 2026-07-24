import type { Job } from "./types.js";

export type SessionInputDeliver = (params: {
  sessionKey: string;
  idempotencyKey: string;
  input: {
    kind: "system";
    type: "job-completion";
    text: string;
    severity: "info";
    data: Record<string, unknown>;
  };
}) => Promise<{
  deliveryId: string;
  status: "queued" | "duplicate" | "processed" | "dropped";
}>;

export type JobCompletionTurnResult = "queued" | "retry" | "skipped";

export function buildJobCompletionTurn(job: Job, summary: string) {
  if (!job.createdBySession) return null;
  const jobPath = `/jobs/${job.id}`;
  return {
    sessionKey: job.createdBySession,
    idempotencyKey: `job-completion:${job.id}`,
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
}): Promise<JobCompletionTurnResult> {
  if (
    params.job.status !== "completed" ||
    params.job.orchestrator?.completionNotifiedAt
  ) {
    return "skipped";
  }
  const delivery = buildJobCompletionTurn(params.job, params.summary);
  if (!delivery) return "skipped";

  const receipt = await params.deliver(delivery);
  if (receipt.status === "dropped") return "retry";

  params.job.orchestrator = {
    ...params.job.orchestrator,
    completionNotifiedAt: (params.now ?? (() => new Date().toISOString()))(),
  };
  return "queued";
}
