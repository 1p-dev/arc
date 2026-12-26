import {
  isOperatorStopAbortReason,
  isStopAbortReason,
  readAbortReason,
  type AbortReason,
} from "../agents/abort-reason.js";
import { OUTPUT_SPENT_ON_THINKING } from "../agents/output-spent-on-thinking.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { turnCutOf, type TurnCutWhy } from "../infra/agent-events.js";
import { logWarn } from "../logger.js";
import { CANCELLED_TURN_MESSAGE } from "../process/command-queue.js";
import type { JournalStatus } from "./fields.js";
import { JOURNAL_RUNTIME_NOTES as NOTES } from "./runtime-notes.js";
import { appendRuntimeTaskEvent, type JournalServiceDeps } from "./service.js";

/**
 * The journal's system-written task events: when a teammate session's run
 * starts, finishes, is handed off or gets stuck, the runtime writes an
 * `event` entry itself (scale `task`, urgency `routine`, `notable` for stuck),
 * so a task going in and out is on record without a token of the agent's.
 *
 * The one writer, called from the session lifecycle's persistence
 * (`gateway/session-lifecycle-state.ts`), which every run's start, end and
 * error passes, and from boot recovery for a run that died with the gateway
 * (`gateway/session-end-notices.ts`). Only a session a `teammate` start made
 * writes one, placed (its own team and a role on its row) or not, inside an
 * arc or outside it, and a coding harness another session started
 * (`journalsItsRuns`), so its tree is on the record whatever the harness
 * writes itself; the main chat, a `sessions_spawn` helper, a harness chat the
 * operator opened and an ordinary chat do not. The entry goes through the same service
 * as the tool's, so who, manager, root, role, teams and arc come from the
 * session's own row. It is keyed on the session and its run, the key its
 * manager's notice of the end carries (`agents/session-end-notice.ts`), so a
 * run's end told twice is written once.
 *
 * A row for each piece of work, not for each turn (protocol test 4: 26 of a
 * run's 39 rows were a start and a finish for every turn of four sessions):
 * a session's start once, its finish once, and a stop, a failure or a timeout
 * whenever it comes, each read against the session's last such row
 * (`startsOrEndsWork`). The rows are marked as the runtime's, and reads leave
 * them out unless they ask for them.
 *
 * A convenience: a failure is logged and never reaches the run.
 */

export type LifecycleEventLike = {
  runId?: string;
  data?: {
    phase?: unknown;
    aborted?: unknown;
    stopReason?: unknown;
    abortReason?: unknown;
    cooldownResetAt?: unknown;
    [key: string]: unknown;
  };
};

type TaskEvent = {
  note: string;
  urgency: "routine" | "notable";
  status: JournalStatus;
};

/** An end for one of these is the run being stuck: a timeout, or an abort nothing named. */
const STUCK_REASONS: ReadonlySet<AbortReason> = new Set<AbortReason>([
  "request_timeout",
  "candidate_timeout",
  "compaction_timeout",
  "unknown",
]);

function readCooldownResetAt(event: LifecycleEventLike): number | undefined {
  const value = event.data?.cooldownResetAt;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

const MAX_FAILURE_DETAIL_CHARS = 300;
const MAX_COOLDOWN_RESET_SPAN_MS = 32 * 24 * 60 * 60 * 1000;

function cleanFailureDetail(raw: string): string | undefined {
  const stripped = raw
    .replace(/^\s*⚠️\s*/u, "")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!stripped) {
    return undefined;
  }
  if (stripped.length <= MAX_FAILURE_DETAIL_CHARS) {
    return stripped;
  }
  return `${stripped.slice(0, MAX_FAILURE_DETAIL_CHARS - 1).trimEnd()}…`;
}

function isDisplayableResetAt(until: unknown, referenceAt: number): until is number {
  return (
    typeof until === "number" &&
    Number.isFinite(until) &&
    until > 0 &&
    until - referenceAt <= MAX_COOLDOWN_RESET_SPAN_MS &&
    !Number.isNaN(new Date(until).getTime())
  );
}

type SerializedModelFailureLike = {
  reason?: unknown;
  title?: unknown;
  why?: unknown;
  attempts?: unknown;
};

type SerializedAttemptLike = {
  provider?: unknown;
  model?: unknown;
  reason?: unknown;
  until?: unknown;
};

/**
 * Summarize why a run failed from a structured `modelFailure` payload on a
 * lifecycle `phase: "error"` event so the starter's end notice names cooling
 * model refs, reset times, and canon `why` instead of a bare "its run failed".
 * Deliberately never falls back to raw `data.error` strings, which may carry
 * paths, identifiers, emails, or untrusted upstream text.
 */
export function extractLifecycleFailureDetail(data: LifecycleEventLike["data"]): {
  detail?: string;
  cooldownUntil?: number;
} {
  if (!data) {
    return {};
  }
  const rawFailure = data.modelFailure;
  if (!rawFailure || typeof rawFailure !== "object") {
    return {};
  }
  const referenceAt =
    typeof data.endedAt === "number" && Number.isFinite(data.endedAt) && data.endedAt > 0 ? data.endedAt : Date.now();
  const explicitReset = readCooldownResetAt({ data });
  const failure = rawFailure as SerializedModelFailureLike;
  const reason = typeof failure.reason === "string" ? failure.reason : undefined;
  if (reason === "gateway_restarting") {
    // The refusal ended the turn. A model that rested before it is no reason to wait for its reset, and `why` names it.
    const restart = cleanFailureDetail(typeof failure.title === "string" ? failure.title : "");
    return restart ? { detail: restart } : {};
  }
  const attempts = Array.isArray(failure.attempts) ? (failure.attempts as SerializedAttemptLike[]) : [];
  const coolingRefs: string[] = [];
  let earliestUntil: number | undefined;
  let sawRateLimitAttempt = false;
  let sawOtherAttempt = false;
  for (const attempt of attempts) {
    if (!attempt || typeof attempt !== "object") {
      continue;
    }
    const attemptReason = typeof attempt.reason === "string" ? attempt.reason : undefined;
    const until = isDisplayableResetAt(attempt.until, referenceAt) ? attempt.until : undefined;
    if (attemptReason === "rate_limit" || until !== undefined) {
      sawRateLimitAttempt = true;
      if (until !== undefined) {
        earliestUntil = earliestUntil === undefined ? until : Math.min(earliestUntil, until);
      }
      const provider = typeof attempt.provider === "string" ? attempt.provider.trim() : "";
      const model = typeof attempt.model === "string" ? attempt.model.trim() : "";
      const ref = provider && model ? `${provider}/${model}` : model || provider;
      if (ref && !coolingRefs.includes(ref) && coolingRefs.length < 3) {
        coolingRefs.push(ref);
      }
    } else {
      sawOtherAttempt = true;
    }
  }
  const cooldownUntil =
    earliestUntil ??
    (explicitReset !== undefined && isDisplayableResetAt(explicitReset, referenceAt) ? explicitReset : undefined);
  const canonWhy = typeof failure.why === "string" ? failure.why.trim() : "";
  if (sawRateLimitAttempt || reason === "rate_limit") {
    const untilIso = cooldownUntil !== undefined ? new Date(cooldownUntil).toISOString() : undefined;
    let summary: string;
    if (coolingRefs.length === 1) {
      summary = untilIso
        ? `${coolingRefs[0]}'s account is cooling until ${untilIso}`
        : `${coolingRefs[0]}'s account is cooling down`;
    } else if (coolingRefs.length > 1) {
      summary = untilIso
        ? `accounts for ${coolingRefs.join(", ")} are cooling until ${untilIso}`
        : `accounts for ${coolingRefs.join(", ")} are cooling down`;
    } else if (untilIso) {
      summary = `account is cooling until ${untilIso}`;
    } else {
      summary = canonWhy || "account is cooling down";
    }
    if (sawOtherAttempt && canonWhy) {
      summary = `${summary}; ${canonWhy}`;
    }
    const detail = cleanFailureDetail(summary);
    return {
      ...(detail ? { detail } : {}),
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    };
  }
  const detail = cleanFailureDetail(canonWhy);
  return detail ? { detail } : {};
}

/**
 * A turn that was still waiting when a newer message or a stop took its place. It ends as an error, since its caller
 * gets no answer, but nothing of it ran and the session goes on, so it is no failure of the session's work. Every
 * runner reports it with this one text, which is compared whole: a longer error that quotes it is still a failure.
 */
function wasReplacedBeforeStart(event: LifecycleEventLike): boolean {
  return event.data?.phase === "error" && event.data.error === CANCELLED_TURN_MESSAGE;
}

/** What a run's start, end or error means for the task, or null when it is not one to record. */
export function taskEventOf(event: LifecycleEventLike): TaskEvent | null {
  const phase = event.data?.phase;
  if (phase === "start") {
    return { note: NOTES.started, urgency: "routine", status: "active" };
  }
  if (phase === "error") {
    if (wasReplacedBeforeStart(event)) {
      return null;
    }
    if (readCooldownResetAt(event) !== undefined) {
      return { note: NOTES.waitingForReset, urgency: "routine", status: "waiting" };
    }
    return { note: NOTES.failed, urgency: "notable", status: "failed" };
  }
  if (phase !== "end") {
    return null;
  }
  if (event.data?.aborted === true) {
    const reason = readAbortReason(event.data.abortReason);
    if (reason === "sessions_yield") {
      return { note: NOTES.handedOff, urgency: "routine", status: "waiting" };
    }
    if (isStopAbortReason(reason)) {
      return { note: NOTES.stopped, urgency: "routine", status: "stopped" };
    }
    // A superseded run, a dropped connection, a disk safeguard and the like
    // are not the task being stuck: nothing is recorded for them.
    return STUCK_REASONS.has(reason) ? { note: NOTES.timedOut, urgency: "notable", status: "blocked" } : null;
  }
  if (event.data?.stopReason === "aborted") {
    return { note: NOTES.stopped, urgency: "routine", status: "stopped" };
  }
  return { note: NOTES.finished, urgency: "routine", status: "completed" };
}

/** What a run's end is for the session's manager (`agents/session-end-notice.ts`). */
export type LifecycleEnd =
  | { outcome: "ended" }
  | { outcome: "stopped"; stoppedBy?: string; cut?: TurnCutWhy }
  | {
      outcome: "died";
      died: "run-failed" | "timed-out" | "output-spent-on-thinking";
      detail?: string;
      cooldownUntil?: number;
    }
  | { outcome: "waiting"; waitingUntil: number };

/** Longest harness end reason a notice carries; a computer's display name is the only part a person chose. */
const MAX_HARNESS_END_REASON_CHARS = 200;

/**
 * A coding harness's mid-turn end reason, from the run's structured `harnessEndReason`, which only the harness
 * client sets (`acp/harness-client/turn.ts`, through `AcpRuntimeError.endReason`): never parsed out of error text, so
 * an adapter's or model's words cannot reach the lead's notice this way. One line, at most 200 characters.
 */
function harnessEndReasonOf(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const reason = value.replace(/\s+/g, " ").trim();
  return reason && reason.length <= MAX_HARNESS_END_REASON_CHARS ? reason : undefined;
}

/**
 * The same reading of a run's end, for its manager: a clean finish ended its
 * work, a stop stopped it, a failure or a timeout killed it. A start, a
 * hand-off, a turn replaced before it started and a run cut short by a
 * restart, a newer message or a dropped caller are none of these. A manager's
 * stop is not told from here: its halt tells it, knowing who stopped it
 * (`agents/session-branch-halt.ts`).
 *
 * A coding harness's turn that someone cut short (`commands/agent.ts`: the
 * operator's Stop, or a newer message from the operator or another session)
 * is a stop by them, and its end says who.
 */
export function lifecycleEndOf(event: LifecycleEventLike): LifecycleEnd | null {
  const cut = turnCutOf(event.data);
  if (cut) {
    return { outcome: "stopped", stoppedBy: cut.by, cut: cut.why };
  }
  const task = taskEventOf(event);
  switch (task?.status) {
    case "completed":
      return { outcome: "ended" };
    case "stopped": {
      const reason = readAbortReason(event.data?.abortReason);
      if (reason === "manager_stop") {
        return null;
      }
      return isOperatorStopAbortReason(reason) ? { outcome: "stopped", stoppedBy: "operator" } : { outcome: "stopped" };
    }
    case "waiting": {
      const waitingUntil = readCooldownResetAt(event);
      return waitingUntil !== undefined ? { outcome: "waiting", waitingUntil } : null;
    }
    case "failed": {
      // A run whose last call thought through its whole output allowance,
      // also after the run continued it at a lower effort (#87).
      if (event.data?.errorKind === OUTPUT_SPENT_ON_THINKING) {
        return { outcome: "died", died: "output-spent-on-thinking" };
      }
      const failure = extractLifecycleFailureDetail(event.data);
      // A coding harness cut mid-turn: whether its computer's link was lost or its adapter exited.
      const detail = failure.detail ?? harnessEndReasonOf(event.data?.harnessEndReason);
      return {
        outcome: "died",
        died: "run-failed",
        ...(detail ? { detail } : {}),
        ...(failure.cooldownUntil !== undefined ? { cooldownUntil: failure.cooldownUntil } : {}),
      };
    }
    case "blocked":
      // A timeout, named. An abort nothing named is the journal's "stuck", but
      // not a death to tell: a reset, a newer message cutting in, a channel's
      // stop and the gateway's drain all end a run that way.
      return readAbortReason(event.data?.abortReason) === "unknown" ? null : { outcome: "died", died: "timed-out" };
    default:
      return null;
  }
}

/** A session `teammate` start placed: its own team and a role are on its row. */
export function isPlacedTeammate(entry: Pick<SessionEntry, "arcTeam" | "role"> | undefined): boolean {
  return Boolean(entry?.arcTeam?.trim() && entry.role?.trim());
}

/**
 * Whether a run's task event starts or ends a piece of work, against the
 * status of the session's last runtime row (null when it has none): a start
 * when it has none, or its last was cut short (stopped, failed, stuck); a
 * hand-off or a finish when it has none or after a start, so an end persisted
 * before its own start, or after the start was pruned, is still written; a
 * stop, a failure or a timeout always. A later turn's start and finish after a
 * finish, and a resumed run after a hand-off, are the same piece of work.
 */
export function startsOrEndsWork(previous: JournalStatus | null, next: JournalStatus): boolean {
  switch (next) {
    case "active":
      return previous === null || previous === "stopped" || previous === "failed" || previous === "blocked";
    case "waiting":
      return previous === null || previous === "active";
    case "completed":
      return previous === null || previous === "active" || previous === "waiting";
    default:
      return true;
  }
}

export async function writeLifecycleTaskEvent(
  params: {
    sessionKey: string;
    entry: Pick<SessionEntry, "arcTeam" | "role"> | undefined;
    event: LifecycleEventLike;
    /**
     * A session that is not placed whose runs go on the record all the same: a `teammate` start's, below a lead
     * with no announce or relay of its own, or a harness another session started (`journalsItsRuns`).
     */
    teammate?: boolean;
  },
  deps?: JournalServiceDeps,
): Promise<void> {
  if (!isPlacedTeammate(params.entry) && params.teammate !== true) {
    return;
  }
  const taskEvent = taskEventOf(params.event);
  if (!taskEvent) {
    return;
  }
  try {
    const written = await appendRuntimeTaskEvent(
      {
        sessionKey: params.sessionKey,
        raw: {
          kind: "event",
          scale: "task",
          urgency: taskEvent.urgency,
          status: taskEvent.status,
          note: taskEvent.note,
        },
        idemKey: params.event.runId ? `${params.sessionKey}:${params.event.runId}` : null,
        onlyAfter: (previous) => startsOrEndsWork(previous, taskEvent.status),
      },
      deps,
    );
    if (!written.ok) {
      logWarn(`journal: task event not written for a session (${written.code})`);
    }
  } catch (error) {
    logWarn(`journal: task event not written (${error instanceof Error ? error.name : "unknown"})`);
  }
}
