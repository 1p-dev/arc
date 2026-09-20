/**
 * Telling a schedule's owner that it stopped working.
 *
 * A scheduled task that fails, times out or loses its delivery path used to say
 * nothing at all unless somebody had configured `failureAlert` or
 * `delivery.failureDestination` first, and almost nobody had: a daily triage
 * task hit its timeout ceiling and stayed broken for two days while the
 * operator saw "checking…" and nothing else.
 *
 * Two rules shape what is here. The decision is made on the outcome the runtime
 * RECORDED -- the run status plus the runtime's own {@link CronRunErrorKind} --
 * never on what the model wrote, because a marker in the reply only ever works
 * in one language. And the notice is bounded the way CI failure mail is: the
 * first failure of a streak, then a doubling cadence while it stays broken, and
 * one line when it recovers. A notice on every run is the same silence by
 * another route.
 */

import { truncateForModel } from "../infra/truncate-for-model.js";
import { resolveCronJobTimeoutMs } from "./service/timeout-policy.js";
import type { CronJob, CronRunErrorKind, CronRunStatus } from "./types.js";

/** What the owner is being told, in the runtime's own vocabulary. */
export type CronOwnerNoticeOutcome = "failed" | "timed-out" | "delivery-failed" | "recovered";

export type CronOwnerNotice = {
  jobId: string;
  jobName: string;
  outcome: CronOwnerNoticeOutcome;
  /** When the run this notice is about started, ms since epoch. */
  runAtMs: number;
  /** Failures in a row: including this run, or the streak that just ended. */
  consecutiveErrors: number;
  /** The wall-clock ceiling the run hit, in seconds. Only on "timed-out". */
  timeoutSeconds?: number;
  /** The runtime's recorded error text, clipped. Never the run's output. */
  error?: string;
};

/** Error text carried into a chat the owner reads; long enough to be useful. */
const ERROR_CLIP_CHARS = 240;

/**
 * The streak at which the next notice is due.
 *
 * One, then twice whatever was last reported. A daily schedule that breaks for
 * a year costs the owner nine notices rather than 365, and never goes quiet for
 * longer than the time it has already been broken.
 */
export function nextOwnerNoticeStreak(lastNoticeStreak: number | undefined): number {
  return typeof lastNoticeStreak === "number" && lastNoticeStreak >= 1 ? lastNoticeStreak * 2 : 1;
}

export type CronOwnerNoticeDecision = {
  job: CronJob;
  status: CronRunStatus;
  errorKind?: CronRunErrorKind;
  error?: string;
  runAtMs: number;
  /**
   * Failures in a row this notice would be about: the count after this run for
   * an error, the count the run just cleared for a success.
   */
  streak: number;
  /** `state.lastOwnerNoticeStreak` as it stood before this run. */
  lastNoticeStreak?: number;
};

/**
 * Decide whether this run's owner hears about it, and as what.
 *
 * Pure: it reads a recorded outcome and returns the notice, so the cadence can
 * be tested without a clock, a store or a channel.
 */
export function decideCronOwnerNotice(params: CronOwnerNoticeDecision): CronOwnerNotice | null {
  // `failureAlert: false` is the owner saying this schedule does not report its
  // failures. It is the switch that already means that, so it stays the only
  // one rather than growing a second.
  if (params.job.failureAlert === false) {
    return null;
  }

  const base = {
    jobId: params.job.id,
    jobName: params.job.name || params.job.id,
    runAtMs: params.runAtMs,
  };

  if (params.status === "ok") {
    // Nothing was reported, so there is nothing to close. A schedule that
    // simply works is not news.
    if (typeof params.lastNoticeStreak !== "number" || params.streak < 1) {
      return null;
    }
    return { ...base, outcome: "recovered", consecutiveErrors: params.streak };
  }

  // A cancelled or skipped run is not a failure: somebody stopped it, or there
  // was nothing to do. Neither is the owner's problem.
  if (params.status !== "error") {
    return null;
  }

  if (params.streak < nextOwnerNoticeStreak(params.lastNoticeStreak)) {
    return null;
  }

  const outcome: CronOwnerNoticeOutcome =
    params.errorKind === "timeout"
      ? "timed-out"
      : params.errorKind === "delivery-target"
        ? "delivery-failed"
        : "failed";
  const timeoutMs = outcome === "timed-out" ? resolveCronJobTimeoutMs(params.job) : undefined;

  return {
    ...base,
    outcome,
    consecutiveErrors: params.streak,
    ...(typeof timeoutMs === "number" ? { timeoutSeconds: Math.round(timeoutMs / 1000) } : {}),
    ...(params.error?.trim()
      ? {
          error: truncateForModel(params.error.trim(), ERROR_CLIP_CHARS, {
            what: "error",
            howToGetTheRest: `read the run history for this task at /cron/${params.job.id}`,
          }),
        }
      : {}),
  };
}

function describeOutcome(notice: CronOwnerNotice): string {
  switch (notice.outcome) {
    case "timed-out":
      return typeof notice.timeoutSeconds === "number"
        ? `ran out of time and was stopped at its ${notice.timeoutSeconds}s ceiling`
        : "ran out of time and was stopped";
    case "delivery-failed":
      return "produced its result but had nowhere to deliver it";
    case "failed":
      return "did not finish";
    case "recovered":
      return "ran successfully again";
  }
}

/**
 * The system entry's text.
 *
 * It states what the runtime knows and asks the agent to say it; the agent
 * writes the actual sentence in whatever language the conversation is in. The
 * run's output is deliberately absent -- the owner is being told a schedule is
 * broken, not shown what it produced.
 */
export function formatCronOwnerNoticeText(notice: CronOwnerNotice): string {
  const first = notice.consecutiveErrors <= 1;
  const lines = [`Scheduled task "${notice.jobName}" (id ${notice.jobId}) ${describeOutcome(notice)}.`];

  if (notice.outcome === "recovered") {
    lines.push(
      first
        ? "It had failed once before this one."
        : `It had failed ${notice.consecutiveErrors} runs in a row before this one.`,
    );
  } else {
    lines.push(
      first
        ? `The attempt started ${new Date(notice.runAtMs).toISOString()}.`
        : `That is ${notice.consecutiveErrors} runs in a row now. The last attempt started ${new Date(notice.runAtMs).toISOString()}.`,
    );
    if (notice.error) {
      lines.push(`Recorded error: ${notice.error}`);
    }
  }

  lines.push(`Run history: /cron/${notice.jobId}`);
  lines.push("");
  lines.push(
    notice.outcome === "recovered"
      ? "Tell the owner in one line, in this conversation's language, that the task is working again."
      : "Tell the owner, in this conversation's language, which task this is, what happened, how many runs in a row, and " +
          "where to look. Do not guess at a cause, and do not quote the task's output.",
  );

  return lines.join("\n");
}
