/**
 * Telling a schedule's owner that it stopped working.
 *
 * A scheduled task that fails, times out or loses its delivery path used to say
 * nothing at all unless somebody had configured `failureAlert` or
 * `delivery.failureDestination` first, and almost nobody had: a daily triage
 * task hit its timeout ceiling and stayed broken for two days while the
 * operator saw "checking…" and nothing else.
 *
 * Three rules shape what is here.
 *
 * The decision is made on the outcome the runtime RECORDED -- the run status,
 * the runtime's own {@link CronRunErrorKind}, and whether a requested delivery
 * was attempted and missed -- never on what the model wrote, because a marker
 * in a reply only ever works in one language.
 *
 * The cadence is per INCIDENT, not per run and not per consecutive-failure
 * streak. An incident opens at the first failure and closes only after
 * {@link INCIDENT_CLOSING_SUCCESSES} successful runs in a row; inside it the
 * failures are counted however they are spaced, and the owner hears about the
 * 1st, 2nd, 4th, 8th and so on. Counting consecutive failures instead gets both
 * ends wrong: a task that alternates fail/ok resets to threshold 1 every cycle
 * and reports for ever, and a run cancelled mid-streak resets the counter while
 * the threshold stays where it was, so the threshold becomes unreachable and
 * the owner is silenced for good.
 *
 * Nothing the run produced reaches the notice. The recorded error string can be
 * the model's own `TASK FAILED:` line or a tool's error payload -- text a task
 * fetched from somewhere -- and this entry lands in the owner's chat as durable
 * system text that every later tool-capable turn reads. Only runtime-classified
 * facts travel: the job, the outcome, the count, the ceiling that fired, and a
 * classified reason from a fixed set.
 */

import type { FailoverReason } from "../canon/reason-policy.js";
import { sanitizeDeliveryChannelId } from "./isolated-agent/missing-delivery-channel.js";
import type { CronJob, CronRunDeliveryOutcome, CronRunErrorKind, CronRunStatus } from "./types.js";

/** What the owner is being told, in the runtime's own vocabulary. */
export type CronOwnerNoticeOutcome = "failed" | "timed-out" | "delivery-failed" | "recovered";

/**
 * What Arc does about a job refused for unreadable settings, as the notice says it: tries it again by itself, does not
 * because the job is switched off or because the scheduler is, or `unknown`, which promises nothing.
 */
export type SettingsRefusalRetry = "scheduled" | "switched-off" | "scheduler-off" | "unknown";

export type CronOwnerNotice = {
  jobId: string;
  jobName: string;
  outcome: CronOwnerNoticeOutcome;
  /** When the run this notice is about started, ms since epoch. */
  runAtMs: number;
  /** Failures in this incident, including this run; the whole count on close. */
  failureCount: number;
  /** The ceiling that actually fired, in seconds. Only on "timed-out". */
  timeoutSeconds?: number;
  /** The runtime's classification of the error. An enum, never the error text. */
  reason?: FailoverReason;
  /** Safe channel id when delivery failed because that channel isn't set up on this Arc. */
  missingChannel?: string;
  /** Runtime-recorded agent and coding app when a read-only harness agent cannot run on Arc. */
  readOnlyAgent?: { agentId: string; codingApp: string };
  /** The run was refused before it started because its agent's settings could not be read. */
  settingsUnreadable?: true;
  /** With `settingsUnreadable`: what happens next, read as the notice is written. Absent reads as `unknown`. */
  settingsRetry?: SettingsRefusalRetry;
  /** A one-time job that may already have done part of its work: stopped, and not run again by itself. */
  acted?: true;
  /** That job ran in its main chat, which may carry on with the work on its own. */
  mainChat?: true;
};

/**
 * Successful runs in a row that close an incident.
 *
 * Three rather than one because a schedule that alternates fail/ok is not
 * fixed, it is flapping, and one recovery line per lucky run is the noise this
 * rule exists to prevent. Three is also short enough that a genuinely repaired
 * daily task is confirmed within the week.
 */
export const INCIDENT_CLOSING_SUCCESSES = 3;

/** How an incident counts one run. A skipped run counts as nothing at all. */
export type CronOwnerRunVerdict = "failure" | "success" | "ignore";

/** The incident bookkeeping carried on the job between runs. */
export type CronOwnerIncident = {
  /** Failures so far in the open incident. Zero means no incident is open. */
  failures: number;
  /** The failure count at which the owner was last told. */
  notifiedAt?: number;
  /** Successful runs since the last failure, towards closing the incident. */
  successes: number;
};

/**
 * The failure count at which the next notice is due.
 *
 * One, then twice whatever was last reported. A daily schedule broken for a
 * year costs the owner nine notices rather than 365, and never goes quiet for
 * longer than the time it has already been broken.
 */
export function nextIncidentNoticeAt(notifiedAt: number | undefined): number {
  return typeof notifiedAt === "number" && notifiedAt >= 1 ? notifiedAt * 2 : 1;
}

/**
 * Did this run do the job it was scheduled for?
 *
 * An `ok` run whose delivery was tried and did not land is a failure even
 * though the agent turn succeeded: the owner asked for a report and no report
 * arrived. Only `missed` counts. The runtime suppresses a delivery on purpose
 * in several healthy cases, and each says so for itself:
 *
 * - `suppressed-stale`: the run started more than three hours late, so the
 *   result is dropped rather than sent. That is every startup catch-up after a
 *   node roll or an overnight outage, on jobs that are working, and inferring
 *   a miss from `delivered === false && deliveryAttempted === true` told every
 *   owner on the tenant otherwise.
 * - `best-effort-missed`: `delivery.bestEffort` is the owner saying "send it if
 *   you can, raise nothing if you cannot". A run failure still reports.
 * - `suppressed-other`: a quiet run that opted out, a partial held back while
 *   subagents finish, nothing to say.
 */
export function classifyCronOwnerRun(params: {
  status: CronRunStatus;
  deliveryOutcome?: CronRunDeliveryOutcome;
}): CronOwnerRunVerdict {
  if (params.status === "error") {
    return "failure";
  }
  if (params.status !== "ok") {
    return "ignore";
  }
  return params.deliveryOutcome === "missed" ? "failure" : "success";
}

export type CronOwnerNoticeDecision = {
  job: CronJob;
  status: CronRunStatus;
  errorKind?: CronRunErrorKind;
  reason?: FailoverReason;
  deliveryOutcome?: CronRunDeliveryOutcome;
  /** Safe channel id when delivery failed because that channel isn't set up on this Arc. */
  missingDeliveryChannel?: string;
  /** Runtime-recorded agent and coding app when a read-only harness agent cannot run on Arc. */
  readOnlyAgent?: { agentId: string; codingApp: string };
  /**
   * The run was refused because its agent's settings could not be read: how many such refusals in a row this
   * makes. They count as one failure, which the owner is told of whatever the incident's
   * count, once: a later one is offered only while no notice of this failure has been accepted.
   */
  settingsUnreadable?: { inARow: number };
  /** The ceiling that fired, in ms, when the timeout policy is what stopped the run. */
  timeoutMs?: number;
  runAtMs: number;
  /** The incident as it stood before this run. */
  incident: CronOwnerIncident;
  /** A one-time job stopped after acting (`state.stoppedAfterActing`): its owner is told, whatever the count. */
  stoppedAfterActing?: boolean;
  /** The run was a turn of the main chat, not of a session of the job's own. */
  mainChat?: boolean;
};

export type CronOwnerNoticeStep = {
  /** The incident to persist after this run. */
  incident: CronOwnerIncident;
  /** The notice to deliver, if this run earned one. */
  notice: CronOwnerNotice | null;
};

const CLEARED_INCIDENT: CronOwnerIncident = { failures: 0, successes: 0 };

/**
 * A job name is operator free text and the wire schema puts no ceiling on it,
 * so it is clipped before it enters a durable transcript entry. The id beside
 * it is what identifies the task anyway.
 */
const JOB_NAME_MAX_CHARS = 120;

function clipJobName(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > JOB_NAME_MAX_CHARS ? `${trimmed.slice(0, JOB_NAME_MAX_CHARS - 1)}…` : trimmed;
}

/**
 * Advance the incident by one run and say whether the owner hears about it.
 *
 * Pure: it reads a recorded outcome and the stored incident and returns the
 * next incident plus the notice, so the cadence can be tested without a clock,
 * a store or a channel. The caller persists `incident` and only marks
 * `notifiedAt` once the notice is actually accepted for delivery.
 */
export function stepCronOwnerIncident(params: CronOwnerNoticeDecision): CronOwnerNoticeStep {
  const verdict = classifyCronOwnerRun(params);
  const incident = params.incident;

  // `failureAlert: false` is the owner saying this schedule does not report its
  // failures. It is the switch that already means that, so it stays the only
  // one rather than growing a second. A read-only-agent refusal still notifies
  // the owner so a stopped schedule never fails silently.
  if (params.job.failureAlert === false && params.errorKind !== "read-only-agent") {
    return { incident: CLEARED_INCIDENT, notice: null };
  }

  // A cancelled or skipped run settles nothing: somebody stopped it, or there
  // was nothing to do. It neither counts against the schedule nor towards
  // proving it fixed.
  if (verdict === "ignore") {
    return { incident, notice: null };
  }

  const base = {
    jobId: params.job.id,
    jobName: clipJobName(params.job.name || "") || params.job.id,
    runAtMs: params.runAtMs,
  };

  if (verdict === "success") {
    if (incident.failures < 1) {
      return { incident: CLEARED_INCIDENT, notice: null };
    }
    const successes = incident.successes + 1;
    if (successes < INCIDENT_CLOSING_SUCCESSES) {
      return { incident: { ...incident, successes }, notice: null };
    }
    // The incident is over. Close it either way, and say so only if the owner
    // was told it had started.
    return {
      incident: CLEARED_INCIDENT,
      notice:
        incident.notifiedAt === undefined ? null : { ...base, outcome: "recovered", failureCount: incident.failures },
    };
  }

  const sameRefusal = (params.settingsUnreadable?.inARow ?? 0) > 1 && incident.failures > 0;
  const failures = sameRefusal ? incident.failures : incident.failures + 1;
  const next: CronOwnerIncident = {
    failures,
    successes: 0,
    ...(incident.notifiedAt === undefined ? {} : { notifiedAt: incident.notifiedAt }),
  };
  const due = params.settingsUnreadable
    ? (incident.notifiedAt ?? 0) < failures
    : failures >= nextIncidentNoticeAt(incident.notifiedAt);
  if (!due && params.stoppedAfterActing !== true) {
    return { incident: next, notice: null };
  }

  const outcome: CronOwnerNoticeOutcome =
    params.errorKind === "timeout"
      ? "timed-out"
      : params.errorKind === "delivery-target" || params.status === "ok"
        ? "delivery-failed"
        : "failed";

  const missingChannel =
    outcome === "delivery-failed" ? sanitizeDeliveryChannelId(params.missingDeliveryChannel) : undefined;
  const readOnlyAgent =
    params.errorKind === "read-only-agent" && params.readOnlyAgent ? params.readOnlyAgent : undefined;

  return {
    incident: next,
    notice: {
      ...base,
      outcome,
      failureCount: failures,
      ...(outcome === "timed-out" && typeof params.timeoutMs === "number"
        ? { timeoutSeconds: Math.round(params.timeoutMs / 1000) }
        : {}),
      ...(params.reason ? { reason: params.reason } : {}),
      ...(missingChannel ? { missingChannel } : {}),
      ...(readOnlyAgent ? { readOnlyAgent } : {}),
      ...(params.settingsUnreadable ? { settingsUnreadable: true as const } : {}),
      ...(params.stoppedAfterActing === true ? { acted: true as const } : {}),
      ...(params.stoppedAfterActing === true && params.mainChat === true ? { mainChat: true as const } : {}),
    },
  };
}

const SETTINGS_RETRY_TEXT: Record<SettingsRefusalRetry, string> = {
  scheduled: "Nothing of it was started. Arc tries it again by itself, and runs it once the settings can be read.",
  "switched-off":
    "Nothing of it was started. The task is switched off, so Arc will not try it again by itself; the owner can run it from the task's page.",
  "scheduler-off":
    "Nothing of it was started. Scheduled tasks are switched off on this Arc, so Arc will not try it again by itself; the owner can run it from the task's page.",
  unknown: "Nothing of it was started. Whether Arc tries it again by itself is not known: do not promise it.",
};

function describeOutcome(notice: CronOwnerNotice): string {
  switch (notice.outcome) {
    case "timed-out":
      return typeof notice.timeoutSeconds === "number"
        ? `ran out of time and was stopped at its ${notice.timeoutSeconds}s ceiling`
        : "ran out of time and was stopped";
    case "delivery-failed":
      return notice.missingChannel
        ? `produced its result, but delivery channel ${notice.missingChannel} isn't set up here`
        : "produced its result and could not deliver it";
    case "failed":
      if (notice.settingsUnreadable) {
        return "did not run because Arc could not read the settings of the agent it runs on";
      }
      return notice.readOnlyAgent
        ? `did not run because ${notice.readOnlyAgent.agentId} is set to change nothing (read-only) and cannot run on Arc`
        : "did not finish";
    case "recovered":
      return "is working again";
  }
}

/**
 * The system entry's text.
 *
 * It states what the runtime knows and asks the agent to say it; the agent
 * writes the actual sentence in whatever language the conversation is in.
 * Nothing the run produced appears here -- not its output, not its recorded
 * error text -- because this entry is durable trusted context in the owner's
 * own chat, and the run's own text is neither trusted nor the owner's.
 */
export function formatCronOwnerNoticeText(notice: CronOwnerNotice): string {
  const lines = [`Scheduled task "${notice.jobName}" (id ${notice.jobId}) ${describeOutcome(notice)}.`];

  if (notice.outcome === "recovered") {
    const clean = `has now run cleanly ${INCIDENT_CLOSING_SUCCESSES} times in a row`;
    lines.push(
      notice.failureCount === 1
        ? `It had failed once, and ${clean}.`
        : `It had failed ${notice.failureCount} times, and ${clean}.`,
    );
  } else {
    lines.push(
      notice.failureCount === 1
        ? `The attempt started ${new Date(notice.runAtMs).toISOString()}.`
        : `That is ${notice.failureCount} failures since it last worked. The latest attempt started ${new Date(notice.runAtMs).toISOString()}.`,
    );
    if (notice.readOnlyAgent) {
      lines.push(
        `Choose ${notice.readOnlyAgent.codingApp} instead, change "What it may change" on ${notice.readOnlyAgent.agentId}'s page to "Its folder", or assign this task to another agent.`,
      );
    }
    if (notice.settingsUnreadable) {
      lines.push(SETTINGS_RETRY_TEXT[notice.settingsRetry ?? "unknown"]);
    }
    if (notice.reason) {
      lines.push(`Classified reason: ${notice.reason}.`);
    }
    if (notice.acted) {
      lines.push(
        "It had already used tools that can change things, so part of its work may be done. Arc will not run it " +
          "again by itself. Tell the owner to check what was done first, and that they can run it again from the " +
          "task's page.",
      );
      if (notice.mainChat) {
        lines.push("It ran in the owner's main chat, which may still carry on with the work on its own.");
      }
    }
  }

  lines.push(`Run history: /cron/${notice.jobId}`);
  lines.push("");
  lines.push(
    notice.outcome === "recovered"
      ? "Tell the owner in one line, in this conversation's language, that the task is working again."
      : notice.readOnlyAgent
        ? "Tell the owner, in this conversation's language, which task did not run, why (the agent is set to change nothing), and what setting, coding app, or agent to choose instead."
        : notice.settingsUnreadable
          ? "Tell the owner, in this conversation's language, which task did not run, why (Arc could not read its agent's settings), and what is said above about another try."
          : "Tell the owner, in this conversation's language, which task this is, what happened, how many failures, and " +
            "where to look. Do not guess at a cause, and do not quote the task's output.",
  );

  return lines.join("\n");
}
