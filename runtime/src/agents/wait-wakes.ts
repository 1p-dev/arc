import { JOURNAL_SCALES, type JournalKind, type JournalScale, type JournalStatus } from "../journal/fields.js";
import type { OpenWaitSubscriber } from "../journal/wait-subscribers.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";
import type { DurableWakeInput } from "./durable-wake-ledger.js";
import { quoteSessionName } from "./session-branch-halt.js";
import type { SessionDeath } from "./session-end-notice.js";
import type { DeliverSessionInputParams } from "./session-input/types.js";

/**
 * Pure decisions and runtime-only wake text for named journal waits (the plan repo
 * open-work-surfaces plan, S3).
 *
 * Every wake goes only to the session that wrote the wait, keyed by
 * `wait-ended:<entryId>` so retries, concurrent triggers and restarts deliver
 * once. Words are runtime-authored from checked fields; model text (task id,
 * headline, session label) is quoted, and a peer's raw journal note is never
 * copied into the wake.
 */

export const WAIT_ENDED_SYSTEM_ENTRY_TYPE = "wait-ended" as const;

/** Durable wake ledger producer kind for `time` waits. */
export const JOURNAL_WAIT_WAKE_KIND = "journal-wait" as const;

/**
 * Task statuses and scales that wake peers waiting on `taskId`: terminal
 * outcomes at task scale or above (`task`, `milestone`, `goal` — matching
 * `task-status.ts`'s `ENDING_SCALES`, where a `step`'s end is progress within
 * the task, not the task's own end). Non-terminal transitions (`active`,
 * `waiting`, `blocked`) and `step`-scale completions never wake waiters:
 * otherwise a busy worker wakes its lead on every flip, a peer's `blocked` or
 * `step` completion spends the wait's single `wait-ended:<entryId>` key so the
 * real task completion is later dropped as a duplicate, and two sessions
 * waiting on each other's tasks with `waiting` or `blocked` form an unbounded
 * wake loop (review-754.md, P1-1 / P2-1 / P2-2 / P2-3).
 */
const TASK_END_STATUSES: ReadonlySet<JournalStatus> = new Set(["completed", "stopped", "failed"]);
const TASK_END_SCALES: ReadonlySet<JournalScale> = new Set(JOURNAL_SCALES.slice(JOURNAL_SCALES.indexOf("task")));
const MAX_LINE = 160;

/**
 * The idempotency key for waking a wait entry, shared by live wakes and ledger
 * reloads. Repeatable event sources (such as `report` wakes) pass an
 * `eventKey` (e.g. the report's basename) so a still-open subscription hears
 * each distinct report while duplicates of the same report still collapse.
 */
export function waitEndedIdempotencyKey(entryId: number, eventKey?: string): string {
  const suffix = eventKey?.trim();
  return suffix ? `wait-ended:${entryId}:${suffix}` : `wait-ended:${entryId}`;
}

/**
 * Whether a committed journal entry should wake peers waiting on its `taskId`.
 *
 * - Runtime rows and entries without a task id never wake.
 * - Only moving into a terminal status (`completed`, `stopped`, or `failed`)
 *   at `task`, `milestone`, or `goal` scale wakes; `step` entries and
 *   `active`/`waiting`/`blocked` transitions never wake.
 * - Repeating the same status (`previousStatus === status`) never wakes.
 */
export function shouldWakeTaskWaiters(params: {
  kind: JournalKind;
  scale: JournalScale;
  status: JournalStatus;
  taskId: string | null;
  runtime: boolean;
  previousStatus: JournalStatus | null;
}): boolean {
  if (params.runtime || !params.taskId) {
    return false;
  }
  if (!TASK_END_SCALES.has(params.scale) || !TASK_END_STATUSES.has(params.status)) {
    return false;
  }
  return params.previousStatus !== params.status;
}

function shortLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line;
}

const SESSION_DEATH_REASON: Record<SessionDeath, string> = {
  "run-failed": "its run failed",
  "timed-out": "its run timed out",
  restart: "a gateway restart cut its run short",
  "not-resumed": "its run could not be resumed",
  "too-old": "its run was cut off too long ago to resume",
  "output-spent-on-thinking": "its last call spent its whole output allowance on thinking",
};

/** The watched session's own newest journal entry, as a turn-end wake reports it (never its note). */
export type WatchedSessionLatestEntry = {
  status: JournalStatus;
  taskId: string | null;
  headline?: string | null;
};

/**
 * Pure. Runtime-only sentence for a watched session dying, being closed, or (a coding harness) finishing a turn.
 * A turn's end is not the work's end: a harness often ends a turn while it waits on something else, so the wake
 * says where the session's own journal last put it, or that it wrote none.
 */
export function buildSessionEndedWakeSummary(params: {
  sessionKey: string;
  label?: string;
  outcome: "died" | "closed" | "ended";
  died?: SessionDeath;
  latest?: WatchedSessionLatestEntry;
}): string {
  const label = params.label?.trim();
  const name = label ? `${quoteSessionName(label)} (${params.sessionKey})` : params.sessionKey;
  if (params.outcome === "closed") {
    return `The session ${name} you were waiting on was closed (moved to the Trash).`;
  }
  if (params.outcome === "ended") {
    const latest = params.latest;
    if (!latest) {
      return `The session ${name} you were waiting on finished its turn. It has no journal entry of its own, so this does not say its work is done.`;
    }
    const task = latest.taskId ? ` on task ${JSON.stringify(latest.taskId)}` : "";
    const headline = latest.headline?.trim() ? `: ${JSON.stringify(shortLine(latest.headline))}` : "";
    return `The session ${name} you were waiting on finished its turn. Its latest journal entry is ${latest.status}${task}${headline}.`;
  }
  const detail = params.died ? ` (${SESSION_DEATH_REASON[params.died]})` : "";
  return `The session ${name} you were waiting on died${detail}.`;
}

/** Pure. Runtime-only sentence for a watched task changing status or ending. */
export function buildTaskStatusWakeSummary(params: {
  taskId: string;
  status: JournalStatus;
  previousStatus: JournalStatus | null;
  who: string;
}): string {
  const task = JSON.stringify(params.taskId);
  const who = JSON.stringify(shortLine(params.who));
  if (TASK_END_STATUSES.has(params.status)) {
    return `Task ${task} ended with status ${params.status} (updated by ${who}).`;
  }
  if (params.previousStatus) {
    return `Task ${task} changed status from ${params.previousStatus} to ${params.status} (updated by ${who}).`;
  }
  return `Task ${task} is now ${params.status} (updated by ${who}).`;
}

/** Pure. Runtime-only sentence for a watched `time` wait arriving. */
export function buildTimeWaitWakeSummary(params: { dueAtIso: string }): string {
  return `The time you waited for (${params.dueAtIso}) has arrived.`;
}

/** Pure. Full `wait-ended` turn text: what ended/arrived, the waiting task and headline, and the carry-on line. */
export function buildWaitEndedText(params: {
  wait: Pick<OpenWaitSubscriber, "taskId" | "status" | "headline" | "note" | "waitsOn">;
  summary: string;
}): string {
  const { wait } = params;
  const said = JSON.stringify(shortLine(wait.headline ?? wait.note));
  return [
    params.summary.trim(),
    `Your task ${JSON.stringify(wait.taskId)} (${said}) was ${wait.status} on ${wait.waitsOn.kind} ${JSON.stringify(wait.waitsOn.ref)}.`,
    "Carry on with the work that waited for it. This notice comes from the runtime, not from a person.",
  ].join("\n");
}

/** Pure. Short UI label for a `wait-ended` system entry. */
export function buildWaitEndedUiMessage(wait: Pick<OpenWaitSubscriber, "taskId" | "waitsOn">): string {
  return `Wait ended (${wait.waitsOn.kind}): ${wait.taskId}`;
}

/** Pure. The `DurableWakeInput` payload for one open wait, shared by direct delivery and the wake ledger. */
export function buildWaitEndedLedgerInput(params: {
  wait: OpenWaitSubscriber;
  summary: string;
  data?: Record<string, unknown>;
}): DurableWakeInput {
  const { wait } = params;
  const uiMessage =
    typeof params.data?.uiMessage === "string" && params.data.uiMessage.trim()
      ? params.data.uiMessage
      : buildWaitEndedUiMessage(wait);
  return {
    type: WAIT_ENDED_SYSTEM_ENTRY_TYPE,
    text: buildWaitEndedText({ wait, summary: params.summary }),
    severity: "info",
    rollupKey: `wait-ended:${wait.taskId}`,
    modelContextLimit: 1,
    data: {
      ...params.data,
      source: "journal-wait",
      waitKind: wait.waitsOn.kind,
      waitRef: wait.waitsOn.ref,
      entryId: wait.entryId,
      taskId: wait.taskId,
      uiMessage,
    },
  };
}

/** Pure. Full `deliverSystemSessionInput` payload for waking one open wait subscriber. */
export function buildWaitEndedDelivery(params: {
  wait: OpenWaitSubscriber;
  summary: string;
  data?: Record<string, unknown>;
  /** Optional per-event suffix for repeatable event sources (`wait-ended:<entryId>:<eventKey>`). */
  eventKey?: string;
  /** Provenance stamp for notices triggered by another session (session-end / task update). */
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
  /** Marks that provenance was computed for this notice; an unstamped notice then fails closed as outside. */
  originRecorded?: true;
}): DeliverSessionInputParams {
  const wake = buildWaitEndedLedgerInput(params);
  return {
    sessionKey: params.wait.sessionKey,
    idempotencyKey: waitEndedIdempotencyKey(params.wait.entryId, params.eventKey),
    steerMode: "interrupt",
    input: {
      kind: "system",
      type: wake.type,
      ...(params.origin ? { origin: params.origin } : {}),
      ...(params.scheduledJobs ? { scheduledJobs: params.scheduledJobs } : {}),
      ...(params.scheduledJobMakers ? { scheduledJobMakers: params.scheduledJobMakers } : {}),
      text: wake.text,
      severity: wake.severity,
      rollupKey: wake.rollupKey,
      modelContextLimit: wake.modelContextLimit,
      data: params.originRecorded ? { ...wake.data, originRecorded: true } : wake.data,
    },
  };
}
