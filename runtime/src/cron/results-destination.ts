// Where a scheduled task's answers go, said in one sentence on the cron tool's
// answer so the agent that set the task up can tell the operator. It reads the
// job as stored, after the gateway settled its delivery
// (`delivery-preflight.ts`): a task that named no destination and whose chat
// cannot receive a channel delivery is stored with delivery "chat" when it was
// made in a person's web chat (each answer is posted back into that chat), and
// with "none" otherwise (its answers are kept in its run history).

import { resolveCronDeliveryPlan } from "./delivery-plan.js";
import type { CronJob } from "./types.js";

export type CronResultsDestinationJob = Pick<CronJob, "payload" | "delivery" | "sessionTarget"> &
  Partial<Pick<CronJob, "id">>;

function isCronResultsDestinationJob(value: unknown): value is CronResultsDestinationJob {
  if (!value || typeof value !== "object") {
    return false;
  }
  const job = value as { payload?: unknown; sessionTarget?: unknown };
  return (
    typeof job.sessionTarget === "string" &&
    Boolean(job.payload) &&
    typeof job.payload === "object" &&
    typeof (job.payload as { kind?: unknown }).kind === "string"
  );
}

export function describeCronResultsDestination(job: CronResultsDestinationJob): string {
  const target = job.sessionTarget;
  if (job.delivery?.mode === "webhook") {
    return `Each run's answer is POSTed to ${job.delivery.to ?? "the webhook URL"}.`;
  }
  if (job.delivery?.mode === "chat") {
    return (
      "Each run's answer is posted back into this chat, the one the task was made in, as your message " +
      "marked with the task's name; it starts no turn here. To have it sent somewhere else instead, update " +
      'the task\'s delivery with a channel and a recipient, or to mode "none" to keep it in the run history only.'
    );
  }
  const plan = resolveCronDeliveryPlan(job as CronJob);
  if (plan.mode === "announce" && plan.requested) {
    const channel = plan.channel && plan.channel !== "last" ? plan.channel : undefined;
    if (channel && plan.to) {
      return `Each run's answer is sent on ${channel} to ${plan.to}.`;
    }
    if (channel) {
      return `Each run's answer is sent on ${channel}.`;
    }
    if (plan.to) {
      return `Each run's answer is sent to ${plan.to}.`;
    }
    return "Each run's answer is sent to the conversation this task belongs to, on the channel that conversation uses.";
  }
  if (target.startsWith("session:")) {
    return "Each run happens in the chat this task is bound to, and its answer appears there.";
  }
  if (target === "main") {
    return "Each run wakes the main chat with this task's text.";
  }
  const runs = job.id ? `cron action "runs" with jobId "${job.id}"` : `cron action "runs"`;
  return (
    `Each run's answer is kept in this task's run history (${runs}, or the task's runs on the ` +
    "Scheduled Tasks page); nothing is sent. To have it sent too, update the task's delivery " +
    "with a channel and a recipient."
  );
}

/**
 * The cron tool's answer for a job it created or edited: the job, plus where
 * its answers go. Anything that is not a job is passed through unchanged.
 */
export function withCronResultsDestination(result: unknown): unknown {
  if (!isCronResultsDestinationJob(result)) {
    return result;
  }
  return { ...result, resultsGoTo: describeCronResultsDestination(result) };
}
