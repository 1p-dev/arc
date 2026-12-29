import { REPORT_WAIT_MS } from "../agents/open-wait-check.js";
import type { SessionDeath } from "../agents/session-end-notice.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  buildSessionEndedWakeSummary,
  buildTaskStatusWakeSummary,
  buildWaitEndedDelivery,
  shouldWakeTaskWaiters,
  type WatchedSessionLatestEntry,
} from "../agents/wait-wakes.js";
import { getJournalDb } from "../journal/database.js";
import type { JournalStatus, JournalWaitKind } from "../journal/fields.js";
import { latestOwnJournalEntry } from "../journal/last-entry.js";
import type { NewJournalEntry } from "../journal/store.js";
import {
  findOpenWaitSubscribers,
  previousTaskStatusBefore,
  type OpenWaitSubscriber,
} from "../journal/wait-subscribers.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { hasActiveJournalTimeWait } from "./journal-wait-timer-state.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

/**
 * The gateway's side of waking sessions whose named journal waits (`waitsOn`)
 * ended or arrived (open-work-surfaces plan, S3).
 *
 * `wakeWaiters` is the single shared helper for `session`, `task`, and `report`
 * (S4) wakes: it finds open waits through `idx_journal_entries_wait`, checks
 * each waiter's session row is still live (indexed lookup, never a scan), and
 * delivers a `wait-ended` system turn keyed by `wait-ended:<entryId>`.
 *
 * Never throws: a delivery failure on one subscriber is logged and never blocks
 * other subscribers, a journal write, or a session-end notice.
 */

export const WAIT_WAKE_EVENTS = {
  woken: "wait-ended-woken",
  failed: "wait-ended-failed",
} as const;

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/wait-wakes"), "wait-wakes");
  return taggedLog;
}

export type WakeWaitersParams = {
  kind: JournalWaitKind;
  ref: string;
  /** Runtime-only sentence describing what ended or arrived (never paths, frames, or untrusted prose). */
  text: string;
  /** Optional structured metadata merged into the `wait-ended` entry's `data`. */
  data?: Record<string, unknown>;
  /** Project scope for matching waits (used by `task` waits; omit for instance-wide kinds such as `session`/`report`). */
  project?: string | null;
  /** Session key never to wake (e.g. the writer of a task update, or the session that ended). */
  excludeSessionKey?: string;
  /** Maximum age of an open wait to wake; defaults to `REPORT_WAIT_MS` (24 h) when `kind === "report"`. */
  maxAgeMs?: number;
  /** Per-waiter text, in place of `text`, where what the wake says depends on the wait (a turn end's task). */
  textFor?: (wait: OpenWaitSubscriber) => string;
  /** Optional per-event suffix appended to `wait-ended:<entryId>` for repeatable event sources (e.g. report fileName). */
  eventKey?: string;
  /** Session whose death/close or journal write triggered this wake, used to stamp the more-outside notice origin. */
  sourceSessionKey?: string;
  /** Wake only waits written before this time (ms): an end that came before a wait was written is not its end. */
  writtenBefore?: number;
};

export type WakeWaitersResult = {
  /** Open, live waits matching `(kind, ref)` (after project, exclusion and age filters). */
  matched: number;
  /** Subscribers whose `wait-ended` wake delivery succeeded. */
  woken: number;
};

export type WakeWaitersNoticeStamp = {
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
};

export type WakeWaitersDeps = {
  now: () => number;
  canonicalSessionKey: (sessionKey: string) => string;
  findSubscribers: (params: {
    kind: JournalWaitKind;
    ref: string;
    project?: string | null;
    excludeSessionKey?: string;
    nowMs: number;
    maxAgeMs?: number;
  }) => OpenWaitSubscriber[];
  isSessionLive: (sessionKey: string) => boolean;
  deliver: (params: DeliverSessionInputParams) => Promise<void>;
  /** The watched session's own newest journal entry, for a turn-end wake's text; absent, the text says none. */
  /**
   * The watched session's own newest journal entry, on `taskId` when given, for a turn-end wake's text; absent, the
   * text says none.
   */
  latestJournalEntry?: (sessionKey: string, taskId?: string) => WatchedSessionLatestEntry | undefined;
  /** Computes the provenance stamp for a notice caused by `sourceSessionKey` waking `receiverSessionKey`. */
  resolveNoticeOrigin?: (params: {
    sourceSessionKey: string;
    receiverSessionKey: string;
  }) => Promise<WakeWaitersNoticeStamp>;
};

export type JournalWriteWakeDeps = WakeWaitersDeps & {
  previousTaskStatus: (params: { taskId: string; project: string | null; beforeId: number }) => JournalStatus | null;
  cancelSupersededTimeWaits: (params: {
    taskId: string;
    project: string | null;
    newerEntryId: number;
  }) => Promise<void> | void;
  scheduleTimeWait: (params: {
    entryId: number;
    sessionKey: string;
    taskId: string;
    project: string | null;
    at: number;
    dueAtIso: string;
    headline?: string | null;
    writingOrigin?: MessageOrigin;
    writingOriginRecorded?: boolean;
  }) => Promise<void> | void;
};

/** Canonical session key as the store names it, falling back to trimmed input when unknown. */
export function canonicalWaitSessionKey(sessionKey: string): string {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return trimmed;
  }
  try {
    return loadSessionEntry(trimmed).canonicalKey;
  } catch {
    return trimmed;
  }
}

/** True when `sessionKey` exists, is not halted, and has not been moved to the Trash. */
export function isWaitSessionLive(sessionKey: string): boolean {
  try {
    const loaded = loadSessionEntry(sessionKey);
    const entry = loaded.entry;
    if (!entry) {
      return false;
    }
    if (typeof entry.haltedAt === "number") {
      return false;
    }
    if (entry.sessionId && isChatGenerationTrashed(loaded.canonicalKey, entry.sessionId)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function gatewayWakeWaitersDeps(): WakeWaitersDeps {
  return {
    now: Date.now,
    canonicalSessionKey: canonicalWaitSessionKey,
    findSubscribers: (params) => findOpenWaitSubscribers(getJournalDb(), params),
    isSessionLive: isWaitSessionLive,
    latestJournalEntry: (sessionKey, taskId) => latestOwnJournalEntry(sessionKey, undefined, taskId),
    deliver: async (params) => {
      // Loaded on the first wake: keeps the session-input plugin runtime out of journal/session-end import graphs.
      const { deliverSystemSessionInput } = await import("../agents/session-input/system-delivery.runtime.js");
      await deliverSystemSessionInput(params);
    },
    resolveNoticeOrigin: async ({ sourceSessionKey, receiverSessionKey }) => {
      const [{ sessionEndNoticeTurn }, { turnProvenanceStamp }] = await Promise.all([
        import("../agents/turn-origin.js"),
        import("../sessions/message-origin.js"),
      ]);
      return turnProvenanceStamp(
        sessionEndNoticeTurn({
          childSessionKey: sourceSessionKey,
          leadSessionKey: receiverSessionKey,
        }),
      );
    },
  };
}

export function gatewayJournalWriteWakeDeps(): JournalWriteWakeDeps {
  return {
    ...gatewayWakeWaitersDeps(),
    previousTaskStatus: (params) => previousTaskStatusBefore(getJournalDb(), params),
    cancelSupersededTimeWaits: async (params) => {
      // Skip the dynamic import entirely when no in-process time wait is armed for this task.
      if (!hasActiveJournalTimeWait(params.taskId, params.project)) {
        return;
      }
      const { cancelSupersededJournalTimeWaits } = await import("./journal-wait-wake.js");
      cancelSupersededJournalTimeWaits(params);
    },
    scheduleTimeWait: async (params) => {
      const [{ scheduleJournalTimeWait }, { narrowNoticeOriginForSession, runtimeNoticeOriginForSession }] =
        await Promise.all([import("./journal-wait-wake.js"), import("../agents/turn-origin.js")]);
      const stamp = params.writingOriginRecorded
        ? narrowNoticeOriginForSession({
            sessionKey: params.sessionKey,
            ...(params.writingOrigin ? { origin: params.writingOrigin } : {}),
          })
        : runtimeNoticeOriginForSession({ sessionKey: params.sessionKey });
      scheduleJournalTimeWait({
        ...params,
        ...(stamp.origin ? { origin: stamp.origin } : {}),
        originRecorded: true,
      });
    },
  };
}

/**
 * Wake every live session with an open journal wait naming `(params.kind, params.ref)`.
 * Returns how many live subscribers matched and how many were successfully woken. Never throws.
 */
export async function wakeWaiters(
  params: WakeWaitersParams,
  deps: WakeWaitersDeps = gatewayWakeWaitersDeps(),
): Promise<WakeWaitersResult> {
  const ref =
    params.kind === "session" || params.kind === "review" ? deps.canonicalSessionKey(params.ref) : params.ref.trim();
  if (!ref) {
    return { matched: 0, woken: 0 };
  }
  const excludeSessionKey = params.excludeSessionKey ? deps.canonicalSessionKey(params.excludeSessionKey) : undefined;
  const maxAgeMs = params.maxAgeMs ?? (params.kind === "report" ? REPORT_WAIT_MS : undefined);
  let subscribers: OpenWaitSubscriber[];
  try {
    subscribers = deps.findSubscribers({
      kind: params.kind,
      ref,
      ...(params.project !== undefined ? { project: params.project } : {}),
      ...(excludeSessionKey ? { excludeSessionKey } : {}),
      nowMs: deps.now(),
      ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
    });
  } catch (error) {
    log().warn(
      { evt: WAIT_WAKE_EVENTS.failed, kind: params.kind, ref, error: String(error) },
      "could not read journal wait subscribers",
    );
    return { matched: 0, woken: 0 };
  }
  let matched = 0;
  let woken = 0;
  for (const wait of subscribers) {
    if (params.writtenBefore !== undefined && wait.at >= params.writtenBefore) {
      continue;
    }
    if (!deps.isSessionLive(wait.sessionKey)) {
      continue;
    }
    matched += 1;
    try {
      let noticeStamp: (WakeWaitersNoticeStamp & { originRecorded: true }) | undefined;
      if (params.sourceSessionKey && deps.resolveNoticeOrigin) {
        try {
          const resolved = await deps.resolveNoticeOrigin({
            sourceSessionKey: params.sourceSessionKey,
            receiverSessionKey: wait.sessionKey,
          });
          noticeStamp = { ...resolved, originRecorded: true };
        } catch {
          // Provenance lookup failed: fail closed as outside rather than falling back to the waiter's last turn.
          noticeStamp = { originRecorded: true };
        }
      }
      await deps.deliver(
        buildWaitEndedDelivery({
          wait,
          summary: params.textFor ? params.textFor(wait) : params.text,
          data: params.data,
          ...(params.eventKey ? { eventKey: params.eventKey } : {}),
          ...noticeStamp,
        }),
      );
      woken += 1;
    } catch (error) {
      log().warn(
        {
          evt: WAIT_WAKE_EVENTS.failed,
          kind: params.kind,
          ref,
          session: wait.sessionKey,
          entryId: wait.entryId,
          error: String(error),
        },
        "could not deliver wait-ended wake to subscriber",
      );
    }
  }
  if (woken > 0) {
    log().info(
      { evt: WAIT_WAKE_EVENTS.woken, kind: params.kind, ref, matched, woken },
      "woke sessions waiting on a named journal wait",
    );
  }
  return { matched, woken };
}

/**
 * Wake sessions waiting on `sessionKey` when it dies, is closed (moved to the Trash), or, a coding harness, ends a
 * turn (`ended`). A turn's end carries the session's own newest journal entry, so the waiter can tell a turn that
 * ended on a wait of its own from work that is done. Each wait still wakes once (`wait-ended:<entryId>`).
 */
export async function wakeSessionEndWaiters(
  params: {
    sessionKey: string;
    outcome: "died" | "closed" | "ended";
    label?: string;
    died?: SessionDeath;
    /** Wake only waits written before this time (the boot re-check: the end it found came at this time). */
    writtenBefore?: number;
  },
  deps: WakeWaitersDeps = gatewayWakeWaitersDeps(),
): Promise<WakeWaitersResult> {
  const canonicalKey = deps.canonicalSessionKey(params.sessionKey);
  // A turn end says where the session stands on the waiter's own task when it journalled that task, else on its
  // newest entry (whose task the text names), read once per task and never failing the wake.
  const latestByTask = new Map<string, WatchedSessionLatestEntry | undefined>();
  const latestFor = (taskId?: string): WatchedSessionLatestEntry | undefined => {
    const key = taskId ?? "";
    if (!latestByTask.has(key)) {
      let read: WatchedSessionLatestEntry | undefined;
      try {
        read = deps.latestJournalEntry?.(canonicalKey, taskId);
      } catch {
        read = undefined;
      }
      latestByTask.set(key, read);
    }
    return latestByTask.get(key);
  };
  const summary = (latest?: WatchedSessionLatestEntry) =>
    buildSessionEndedWakeSummary({
      sessionKey: canonicalKey,
      ...(params.label ? { label: params.label } : {}),
      outcome: params.outcome,
      ...(params.died ? { died: params.died } : {}),
      ...(latest ? { latest } : {}),
    });
  const wakeParams = {
    ref: canonicalKey,
    excludeSessionKey: canonicalKey,
    sourceSessionKey: canonicalKey,
    ...(params.writtenBefore !== undefined ? { writtenBefore: params.writtenBefore } : {}),
    text: summary(),
    ...(params.outcome === "ended"
      ? { textFor: (wait: OpenWaitSubscriber) => summary(latestFor(wait.taskId) ?? latestFor()) }
      : {}),
    data: {
      endedSessionKey: canonicalKey,
      outcome: params.outcome,
      ...(params.died ? { died: params.died } : {}),
      // A harness's turn end quotes the harness's own journal words, so the turn it wakes never has owner authority
      // and an inside stamp never lets the notice join a running turn (`isHarnessWorkNotice`).
      ...(params.outcome === "ended" ? { ownerAuthorityWithheld: true } : {}),
    },
  };
  const sessionRes = await wakeWaiters({ kind: "session", ...wakeParams }, deps);
  const reviewRes = await wakeWaiters({ kind: "review", ...wakeParams }, deps);
  return {
    matched: sessionRes.matched + reviewRes.matched,
    woken: sessionRes.woken + reviewRes.woken,
  };
}

/**
 * Post-commit journal hook (`journal/service.ts`): cancels superseded `time`
 * waits on `entry.taskId`, arms a new durable `time` wait when `entry.waitsOn`
 * is `time`, and wakes peer sessions waiting on `entry.taskId` when its status
 * changed or ended. Never throws.
 */
export async function notifyJournalWriteWaiters(
  entry: NewJournalEntry,
  written: { id: number; at: number },
  deps: JournalWriteWakeDeps = gatewayJournalWriteWakeDeps(),
  context?: { writingOrigin?: MessageOrigin; writingOriginRecorded?: boolean },
): Promise<WakeWaitersResult> {
  if (entry.runtime) {
    return { matched: 0, woken: 0 };
  }
  if (entry.taskId) {
    try {
      await deps.cancelSupersededTimeWaits({ taskId: entry.taskId, project: entry.project, newerEntryId: written.id });
    } catch (error) {
      log().warn(
        { evt: WAIT_WAKE_EVENTS.failed, taskId: entry.taskId, entryId: written.id, error: String(error) },
        "could not cancel superseded journal time waits",
      );
    }
  }
  if (entry.waitsOn?.kind === "time" && entry.taskId) {
    try {
      await deps.scheduleTimeWait({
        entryId: written.id,
        sessionKey: entry.sessionKey,
        taskId: entry.taskId,
        project: entry.project,
        at: written.at,
        dueAtIso: entry.waitsOn.ref,
        headline: entry.headline ?? null,
        ...(context?.writingOrigin !== undefined ? { writingOrigin: context.writingOrigin } : {}),
        ...(context?.writingOriginRecorded ? { writingOriginRecorded: true } : {}),
      });
    } catch (error) {
      log().warn(
        { evt: WAIT_WAKE_EVENTS.failed, taskId: entry.taskId, entryId: written.id, error: String(error) },
        "could not schedule journal time wait",
      );
    }
  }
  if (!entry.taskId) {
    return { matched: 0, woken: 0 };
  }
  let previousStatus: JournalStatus | null;
  try {
    previousStatus = deps.previousTaskStatus({
      taskId: entry.taskId,
      project: entry.project,
      beforeId: written.id,
    });
  } catch (error) {
    log().warn(
      { evt: WAIT_WAKE_EVENTS.failed, taskId: entry.taskId, entryId: written.id, error: String(error) },
      "could not read previous task status before waking waiters",
    );
    return { matched: 0, woken: 0 };
  }
  if (
    !shouldWakeTaskWaiters({
      kind: entry.kind,
      scale: entry.scale,
      status: entry.status,
      taskId: entry.taskId,
      runtime: entry.runtime,
      previousStatus,
    })
  ) {
    return { matched: 0, woken: 0 };
  }
  return await wakeWaiters(
    {
      kind: "task",
      ref: entry.taskId,
      project: entry.project,
      excludeSessionKey: entry.sessionKey,
      sourceSessionKey: entry.sessionKey,
      text: buildTaskStatusWakeSummary({
        taskId: entry.taskId,
        status: entry.status,
        previousStatus,
        who: entry.who,
      }),
      data: {
        updatedEntryId: written.id,
        updatedTaskId: entry.taskId,
        status: entry.status,
        previousStatus,
        updatedBy: entry.who,
      },
    },
    deps,
  );
}
