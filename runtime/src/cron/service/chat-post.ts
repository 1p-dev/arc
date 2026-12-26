// The scheduler's half of a chat delivery (`delivery.mode: "chat"`): when an
// isolated run ends, however it ends, its answer or a failure line goes to the
// chat the task recorded, and the run says what became of it. The write is the
// gateway's (`gateway/cron-chat-delivery.ts`, through `deps.postCronResultToChat`).
//
// A chat that is gone or in the Trash is not posted into, on purpose: the
// run's answer stays in its run history, the delivery reads not-delivered with
// the reason, and it is not a failure the owner is told about (the chat they
// would be told in is the one that went).

import { buildCronChatPost, type CronChatPostOutcome, type CronChatPostRun } from "../chat-delivery.js";
import type { CronJob, CronRunOutcome } from "../types.js";
import { isSettingsRefusal, settingsRefusalCount } from "./settings-retry.js";
import type { CronServiceState } from "./state.js";

type PostableRun = CronChatPostRun &
  Pick<CronRunOutcome, "deliveryOutcome" | "deliveryError"> & {
    delivered?: boolean;
    deliveryAttempted?: boolean;
  };

/** The run's outcome with what became of its chat post, or unchanged for any other delivery. */
export function postRunToChat<T extends PostableRun>(state: CronServiceState, job: CronJob, run: T): T {
  const post = state.deps.postCronResultToChat;
  if (job.delivery?.mode !== "chat" || !post) {
    return run;
  }
  const sessionKey = job.delivery.sessionKey?.trim();
  if (!sessionKey) {
    return {
      ...run,
      delivered: false,
      deliveryOutcome: "suppressed-other",
      deliveryError: "not posted: the task has no chat recorded",
    };
  }
  if (isSettingsRefusal(run) && settingsRefusalCount(job) > 0) {
    // The chat was told at the first refusal in a row; the tries after it say nothing until one runs.
    return { ...run, deliveryOutcome: "suppressed-other" };
  }
  const runAtMs = job.state.runningAtMs ?? state.deps.nowMs();
  const chatPost = buildCronChatPost({ job, run, runAtMs });
  if (!chatPost) {
    return run.status === "skipped" ? run : { ...run, deliveryOutcome: "suppressed-other" };
  }
  let outcome: CronChatPostOutcome;
  try {
    outcome = post({ sessionKey, post: chatPost });
  } catch (err) {
    state.deps.log.warn({ jobId: job.id, err: String(err) }, "cron: chat post failed");
    return { ...run, delivered: false, deliveryAttempted: true, deliveryOutcome: "missed", deliveryError: String(err) };
  }
  if (outcome.status === "posted") {
    return { ...run, delivered: true, deliveryAttempted: true, deliveryOutcome: "delivered" };
  }
  return { ...run, delivered: false, deliveryOutcome: "suppressed-other", deliveryError: outcome.reason };
}
