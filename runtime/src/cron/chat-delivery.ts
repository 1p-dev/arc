// What a chat delivery (`delivery.mode: "chat"`) posts into the chat that
// created a scheduled task: each run's final answer as the agent's message,
// marked with the task, or one short line when the run failed. Pure: the
// gateway writes it into the chat without starting a turn there
// (`gateway/cron-chat-delivery.ts`).
//
// An agent's row, not a typed system entry. The answer is the agent's own words
// from its isolated run, and it may quote what that run read (a page, an
// inbox); a system entry reaches the model as platform context, which is more
// authority than such text should carry. A channel delivery's mirror lands the
// same way: an assistant row (`config/sessions/transcript.ts`).

import { isSilentReplyText } from "../auto-reply/tokens.js";
import type { FailoverReason } from "../canon/reason-policy.js";
import { hasModelWalkErrorText } from "../sessions/owner-failure-redaction.js";
import {
  buildCronJobLabel,
  buildQuietCronDeliveryText,
  isSentryOnlyResponse,
  resolveSentryAckMaxChars,
} from "./isolated-agent/helpers.js";
import type { CronJob, CronRunErrorKind, CronRunStatus } from "./types.js";

/**
 * The marker on the posted row, stored under `playerOneScheduledTask`
 * (`sessions/scheduled-task-post.ts`). It is what the chat draws the task's
 * name from, and it tells the row apart from a reply to a person.
 */
export type CronChatPostMarker = {
  jobId: string;
  jobName: string;
  runAtMs: number;
  status: "ok" | "error";
  ownerFailure?: boolean;
};

export type CronChatPost = {
  text: string;
  marker: CronChatPostMarker;
  /** One post per run: a retried or replayed write appends once. */
  idempotencyKey: string;
};

/** Whether the chat could take the post. The row itself lands after any turn the chat is running. */
export type CronChatPostOutcome = { status: "posted" } | { status: "not-posted"; reason: string };

export type CronChatPostRun = {
  status: CronRunStatus;
  error?: string;
  errorKind?: CronRunErrorKind;
  errorReason?: FailoverReason;
  ownerFailure?: boolean;
  timeoutMs?: number;
  /** The run's last non-empty answer, not truncated. */
  outputText?: string;
  summary?: string;
};

const FAILURE_REASON_MAX_CHARS = 280;

export function cronChatPostIdempotencyKey(jobId: string, runAtMs: number): string {
  return `cron:${jobId}:chat:${runAtMs}`;
}

function taskName(job: Pick<CronJob, "id" | "name">): string {
  const name = job.name?.replace(/\s+/g, " ").trim();
  return name || `job ${job.id.slice(0, 8)}`;
}

function failureReason(run: CronChatPostRun): string {
  if (run.errorKind === "timeout") {
    return typeof run.timeoutMs === "number" && run.timeoutMs > 0
      ? `it ran out of time at its ${Math.round(run.timeoutMs / 1000)}s limit`
      : "it ran out of time";
  }
  const firstLine = (run.error ?? "").split("\n").find((line) => line.trim()) ?? "";
  const reason = firstLine.trim();
  if (!reason) {
    return "it failed";
  }
  return reason.length > FAILURE_REASON_MAX_CHARS ? `${reason.slice(0, FAILURE_REASON_MAX_CHARS - 1)}…` : reason;
}

/**
 * The post for one finished run, or nothing to post: a skipped run (cancelled,
 * or nothing to run), a run whose agent chose to say nothing (the silent reply
 * token, as a channel delivery reads it), and a quiet run of a task that asked
 * to stay quiet (`delivery.deliverWhenQuiet: false`). A quiet run otherwise posts the
 * agent's narration without the Sentry ack token, or "Nothing to report." with
 * the task's label, as a channel delivery does.
 */
export function buildCronChatPost(params: {
  job: Pick<CronJob, "id" | "name" | "delivery">;
  run: CronChatPostRun;
  runAtMs: number;
}): CronChatPost | undefined {
  const { job, run, runAtMs } = params;
  if (run.status === "skipped") {
    return undefined;
  }
  const name = taskName(job);
  const marker: CronChatPostMarker = {
    jobId: job.id,
    jobName: name,
    runAtMs,
    status: run.status === "ok" ? "ok" : "error",
  };
  const idempotencyKey = cronChatPostIdempotencyKey(job.id, runAtMs);
  if (run.errorKind === "agent-settings-unreadable") {
    return { text: `"${name}" did not run: Arc couldn't read its agent's settings.`, marker, idempotencyKey };
  }
  if (run.status === "error") {
    const reason = failureReason(run);
    const text = `"${name}" did not finish: ${reason}${/[.!?…]$/.test(reason) ? "" : "."}`;
    const isOwnerFailure =
      run.ownerFailure === true || run.errorReason !== undefined || hasModelWalkErrorText(run.error);
    const errorMarker = isOwnerFailure ? { ...marker, ownerFailure: true } : marker;
    return { text, marker: errorMarker, idempotencyKey };
  }
  const answer = run.outputText?.trim() || run.summary?.trim() || "";
  if (isSilentReplyText(answer)) {
    return undefined;
  }
  const payloads = [{ text: answer }];
  const quiet = !answer || isSentryOnlyResponse(payloads, resolveSentryAckMaxChars());
  if (!quiet) {
    return { text: answer, marker, idempotencyKey };
  }
  if (job.delivery?.deliverWhenQuiet === false) {
    return undefined;
  }
  const text = buildQuietCronDeliveryText(payloads, buildCronJobLabel({ id: job.id, name }));
  return { text, marker, idempotencyKey };
}
