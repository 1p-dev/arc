import { isStopAbortReason, readAbortReason, type AbortReason } from "../agents/abort-reason.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { logWarn } from "../logger.js";
import type { JournalStatus } from "./fields.js";
import { appendJournalEntry, type JournalServiceDeps } from "./service.js";

/**
 * The journal's system-written task events: when a teammate session's run
 * starts, finishes, is handed off or gets stuck, the runtime writes an
 * `event` entry itself (scale `task`, urgency `routine`, `notable` for stuck),
 * so a task going in and out is on record without a token of the agent's.
 *
 * The one writer, called from the session lifecycle's persistence
 * (`gateway/session-lifecycle-state.ts`), which every run's start, end and
 * error passes. Only a session `teammate` start placed writes one (its own
 * team and a role on its row); the main chat, a helper and an ordinary chat do
 * not. The entry goes through the same service as the tool's, so who, manager,
 * root, role, teams and arc come from the session's own row.
 *
 * A convenience: a failure is logged and never reaches the run.
 */

export type LifecycleEventLike = {
  data?: { phase?: unknown; aborted?: unknown; stopReason?: unknown; abortReason?: unknown };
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

/** What a run's start, end or error means for the task, or null when it is not one to record. */
export function taskEventOf(event: LifecycleEventLike): TaskEvent | null {
  const phase = event.data?.phase;
  if (phase === "start") {
    return { note: "Started a task.", urgency: "routine", status: "active" };
  }
  if (phase === "error") {
    return { note: "Stuck: the run failed.", urgency: "notable", status: "failed" };
  }
  if (phase !== "end") {
    return null;
  }
  if (event.data?.aborted === true) {
    const reason = readAbortReason(event.data.abortReason);
    if (reason === "sessions_yield") {
      return { note: "Handed off: paused for another task.", urgency: "routine", status: "waiting" };
    }
    if (isStopAbortReason(reason)) {
      return { note: "Stopped.", urgency: "routine", status: "stopped" };
    }
    // A superseded run, a dropped connection, a disk safeguard and the like
    // are not the task being stuck: nothing is recorded for them.
    return STUCK_REASONS.has(reason)
      ? { note: "Stuck: the run timed out.", urgency: "notable", status: "blocked" }
      : null;
  }
  if (event.data?.stopReason === "aborted") {
    return { note: "Stopped.", urgency: "routine", status: "stopped" };
  }
  return { note: "Finished the task.", urgency: "routine", status: "completed" };
}

/** A session `teammate` start placed: its own team and a role are on its row. */
export function isPlacedTeammate(entry: Pick<SessionEntry, "arcTeam" | "role"> | undefined): boolean {
  return Boolean(entry?.arcTeam?.trim() && entry.role?.trim());
}

export async function writeLifecycleTaskEvent(
  params: { sessionKey: string; entry: Pick<SessionEntry, "arcTeam" | "role"> | undefined; event: LifecycleEventLike },
  deps?: JournalServiceDeps,
): Promise<void> {
  if (!isPlacedTeammate(params.entry)) {
    return;
  }
  const taskEvent = taskEventOf(params.event);
  if (!taskEvent) {
    return;
  }
  try {
    const written = await appendJournalEntry(
      {
        sessionKey: params.sessionKey,
        raw: {
          kind: "event",
          scale: "task",
          urgency: taskEvent.urgency,
          status: taskEvent.status,
          note: taskEvent.note,
        },
        idemKey: null,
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
