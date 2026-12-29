import { createHash } from "node:crypto";
import { isHarnessSessionRow } from "../acp/runtime/session-meta.js";
import {
  buildOpenWaitEscalationText,
  buildOpenWaitText,
  decideOpenWaitCheck,
  localLiveness,
  OPEN_WAIT_SCAN,
  OPEN_WAIT_MAX_AGE_MS,
  type CheckedWait,
  type OpenWaitDecision,
  type WaitLiveness,
} from "../agents/open-wait-check.js";
import type { SessionEndRow } from "../agents/session-end-notice.js";
import { findRecordedSessionInputOutcome, type RecordedSessionInputOutcome } from "../agents/session-input/store.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import type { PendingReason } from "../agents/session-pending-work.js";
import { waitEndedIdempotencyKey } from "../agents/wait-wakes.js";
import { getJournalDb, runJournalDbWrite } from "../journal/database.js";
import {
  filterStillLatestOpenWaitEntryIds,
  markOpenWaitsEscalated,
  markOpenWaitsTold,
  readOpenWaitMarks,
  readOpenWaits,
  type OpenWait,
  type OpenWaitMark,
} from "../journal/open-waits.js";
import { defaultWaitRefDeps, resolveWaitRef, type WaitRefDeps, type WaitRefStatus } from "../journal/wait-refs.js";
import { inWriteTransaction } from "../journal/write-entry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";
import { gatewaySessionEndDeps } from "./session-end-notices.js";

/**
 * The gateway's side of the run-end check for waits nothing will wake
 * (`agents/open-wait-check.ts`): the journal and store reads it needs, the
 * marks it keeps in journal.db (`journal_wait_checks`), and the turns it gives.
 * Called when a run of a session whose runs the journal records ends cleanly
 * (`session-lifecycle-state.ts`, through `open-wait-check.runtime.ts`). A
 * convenience: a failure is logged and never reaches the run, and a store it
 * cannot read counts the wait as alive, so a broken read never nags.
 */

export const OPEN_WAIT_TYPE = "open-wait" as const;

export const OPEN_WAIT_EVENTS = {
  told: "open-wait-told",
  escalated: "open-wait-escalated",
  failed: "open-wait-failed",
} as const;

let taggedLog: ReturnType<typeof createTaggedLogger> | undefined;
function log() {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("gateway/open-wait"), "open-wait");
  return taggedLog;
}

export type OpenWaitNoticeOrigin = {
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
};

export type OpenWaitCheckDeps = {
  now: () => number;
  readOpenWaits: (sessionKey: string, nowMs: number) => OpenWait[];
  /** A wait naming a session, task, run, question or lock: is it still there and open? */
  liveness: (sessionKey: string, wait: OpenWait, nowMs: number) => WaitLiveness;
  readMarks: (sessionKey: string, waits: readonly OpenWait[]) => Map<number, OpenWaitMark>;
  markTold: (sessionKey: string, entryIds: readonly number[], at: number) => Promise<void>;
  markEscalated: (sessionKey: string, entryIds: readonly number[], at: number) => Promise<void>;
  pendingWork: (sessionKey: string, row: SessionEndRow) => Promise<readonly PendingReason[]>;
  readRow: (sessionKey: string) => SessionEndRow | undefined;
  deliver: (params: DeliverSessionInputParams) => Promise<void>;
  /** Computes the notice origin for `sessionKey` narrowed by `sourceSessionKeys`, latest turn stamps, and optional ended `runId`. */
  resolveOrigin?: (params: {
    sessionKey: string;
    sourceSessionKeys?: readonly string[];
    runId?: string;
  }) => Promise<OpenWaitNoticeOrigin>;
  /** Re-checks which candidate `entryIds` are still their task's latest open wait right before delivery. */
  filterStillOpen?: (entryIds: readonly number[]) => readonly number[];
};

function readSafely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

const ALIVE: WaitLiveness = { alive: true };

/** How long a wait on a task nobody has journaled yet stays a wait (the write warns of it: `journal/wait-refs.ts`). */
export const TASK_APPEAR_GRACE_MS = 60 * 60_000;

const STALE: Record<Exclude<WaitRefStatus, "open">, WaitLiveness> = {
  ended: { alive: false, why: "ended" },
  passed: { alive: false, why: "passed" },
  missing: { alive: false, why: "missing" },
};

/**
 * A wait naming another store's thing, read there through the write's own resolver (`journal/wait-refs.ts`): a run,
 * question or lock counts only as the writer's own, and a task in the entry's own project. Exported for tests.
 */
export function storeLiveness(
  sessionKey: string,
  wait: OpenWait,
  nowMs: number,
  deps: WaitRefDeps = defaultWaitRefDeps(),
): WaitLiveness {
  if (!wait.waitsOn) {
    return { alive: false, why: "unnamed" };
  }
  const status = resolveWaitRef(sessionKey, wait.waitsOn, { project: wait.project, nowMs }, deps);
  // A task nobody has journaled yet is a hand-off waiting for the worker's first entry; past the grace, it never came.
  if (status === "missing" && wait.waitsOn.kind === "task" && nowMs - wait.at < TASK_APPEAR_GRACE_MS) {
    return ALIVE;
  }
  return status === "open" ? ALIVE : STALE[status];
}

function recordedInputOutcome(sessionKey: string, idempotencyKey: string): RecordedSessionInputOutcome | undefined {
  return findRecordedSessionInputOutcome(getPlayerOneDb(), sessionKey, idempotencyKey);
}

/**
 * `storeLiveness`, and for a wait on a session or a task also whether its wake has been used. Such a wait wakes its
 * session once (`wait-ended:<entryId>`; the queue takes that key a single time), so one still open after its wake, as
 * when the turn it woke was stopped, is a wait nothing will wake, even while the session or task it names is there.
 */
export function wakeableLiveness(
  sessionKey: string,
  wait: OpenWait,
  nowMs: number,
  deps: { liveness: typeof storeLiveness; outcomeOf: typeof recordedInputOutcome } = {
    liveness: storeLiveness,
    outcomeOf: recordedInputOutcome,
  },
): WaitLiveness {
  const liveness = deps.liveness(sessionKey, wait, nowMs);
  if (
    !liveness.alive ||
    (wait.waitsOn?.kind !== "session" && wait.waitsOn?.kind !== "review" && wait.waitsOn?.kind !== "task")
  ) {
    return liveness;
  }
  const outcome = deps.outcomeOf(sessionKey, waitEndedIdempotencyKey(wait.entryId));
  // Still queued: the wake is on its way, or its turn is the one running.
  return outcome === "processed" || outcome === "dropped" ? { alive: false, why: "woken" } : liveness;
}

export function gatewayOpenWaitDeps(): OpenWaitCheckDeps {
  const sessionEnd = gatewaySessionEndDeps();
  return {
    now: Date.now,
    readOpenWaits: (sessionKey, nowMs) =>
      readOpenWaits(getJournalDb(), {
        sessionKey,
        nowMs,
        maxAgeMs: OPEN_WAIT_MAX_AGE_MS,
        limit: OPEN_WAIT_SCAN,
      }),
    liveness: (sessionKey, wait, nowMs) => readSafely(() => wakeableLiveness(sessionKey, wait, nowMs), ALIVE),
    readMarks: (sessionKey, waits) => readOpenWaitMarks(getJournalDb(), sessionKey, waits),
    markTold: (sessionKey, entryIds, at) =>
      runJournalDbWrite(() =>
        inWriteTransaction(getJournalDb(), (db) => markOpenWaitsTold(db, { sessionKey, entryIds, at })),
      ),
    markEscalated: (sessionKey, entryIds, at) =>
      runJournalDbWrite(() =>
        inWriteTransaction(getJournalDb(), (db) => markOpenWaitsEscalated(db, { sessionKey, entryIds, at })),
      ),
    pendingWork: sessionEnd.pendingWork,
    readRow: sessionEnd.readRow,
    deliver: async (params) => {
      // Loaded on the first turn, as the session-end notice loads it: the queue's delivery brings the plugin runtime.
      const { deliverSystemSessionInput } = await import("../agents/session-input/system-delivery.runtime.js");
      await deliverSystemSessionInput(params);
    },
    resolveOrigin: async ({ sessionKey, sourceSessionKeys, runId }) => {
      const { runtimeNoticeOriginForSession } = await import("../agents/turn-origin.js");
      return runtimeNoticeOriginForSession({
        sessionKey,
        sourceSessionKeys,
        ...(runId ? { runId } : {}),
      });
    },
    filterStillOpen: (entryIds) => filterStillLatestOpenWaitEntryIds(getJournalDb(), entryIds),
  };
}

/** One key per set of entries: the same list told twice (a retry, a restart before its mark) lands once. */
function keyOf(prefix: string, sessionKey: string, waits: readonly CheckedWait[]): string {
  const ids = waits.map((wait) => wait.entryId).toSorted((a, b) => a - b);
  const digest = createHash("sha256")
    .update(JSON.stringify([sessionKey, ids]))
    .digest("base64url")
    .slice(0, 22);
  return `${prefix}:${digest}`;
}

function dataOf(
  sessionKey: string,
  waits: readonly CheckedWait[],
  to: "self" | "manager",
  ownerAuthorityWithheld: boolean,
) {
  return {
    sessionKey,
    to,
    entryIds: waits.map((wait) => wait.entryId),
    taskIds: waits.map((wait) => wait.taskId),
    ...(ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
    uiMessage:
      to === "self"
        ? `Open work nothing will wake: ${waits.length} task${waits.length === 1 ? "" : "s"}`
        : `A session below has open work nothing will wake: ${waits.length} task${waits.length === 1 ? "" : "s"}`,
  };
}

/**
 * The check for one session whose run ended cleanly at about `now`. `runStartedAt` is when that run began, so a
 * turn given before it counts as read. Never throws.
 */
export async function checkOpenWaitsAtRunEnd(
  params: { sessionKey: string; row: SessionEndRow; runStartedAt?: number; runId?: string },
  deps: OpenWaitCheckDeps = gatewayOpenWaitDeps(),
): Promise<OpenWaitDecision> {
  const none: OpenWaitDecision = { tell: [], escalate: [] };
  const { sessionKey, row } = params;
  try {
    const nowMs = deps.now();
    const open = deps.readOpenWaits(sessionKey, nowMs);
    if (open.length === 0) {
      return none;
    }
    const waits: CheckedWait[] = open.map((wait) => ({
      ...wait,
      liveness: localLiveness(wait, nowMs) ?? deps.liveness(sessionKey, wait, nowMs),
    }));
    if (waits.every((wait) => wait.liveness.alive)) {
      return none;
    }
    const marks = deps.readMarks(sessionKey, waits);
    const leadKey = leadKeyOf(row);
    const leadRow = leadKey ? deps.readRow(leadKey) : undefined;
    const decision = decideOpenWaitCheck({
      waits,
      marks,
      // Use the ended run's own `startedAt` so a newer turn that already updated `row.startedAt`
      // does not hide its own queued input from `countWaitingSessionInputsForSession`.
      pending: await deps.pendingWork(
        sessionKey,
        params.runStartedAt === undefined ? row : { ...row, startedAt: params.runStartedAt },
      ),
      runStartedAt: params.runStartedAt,
      // A manager that is gone or halted is told nothing: it reads nothing until it is sent on.
      hasManager: Boolean(leadKey && leadRow && typeof leadRow.haltedAt !== "number"),
    });
    const keepStillOpen = (items: readonly CheckedWait[]): CheckedWait[] => {
      if (!deps.filterStillOpen || items.length === 0) {
        return [...items];
      }
      const stillOpen = new Set(deps.filterStillOpen(items.map((wait) => wait.entryId)));
      return items.filter((wait) => stillOpen.has(wait.entryId));
    };
    const resolveStamp = async (
      targetSessionKey: string,
      sourceSessionKeys: readonly string[],
    ): Promise<(OpenWaitNoticeOrigin & { originRecorded: true }) | undefined> => {
      if (!deps.resolveOrigin) {
        return undefined;
      }
      try {
        const resolved = await deps.resolveOrigin({
          sessionKey: targetSessionKey,
          sourceSessionKeys,
          ...(params.runId ? { runId: params.runId } : {}),
        });
        return { ...resolved, originRecorded: true };
      } catch {
        return { originRecorded: true };
      }
    };
    const writerIsHarness = isHarnessSessionRow(sessionKey, row);
    let deliveredTell: CheckedWait[] = [];
    if (decision.tell.length > 0) {
      const selfStamp = await resolveStamp(sessionKey, [sessionKey]);
      const tell = keepStillOpen(decision.tell);
      if (tell.length > 0) {
        await deps.deliver({
          sessionKey,
          idempotencyKey: keyOf("open-wait", sessionKey, tell),
          input: {
            kind: "system",
            type: OPEN_WAIT_TYPE,
            ...(selfStamp?.origin ? { origin: selfStamp.origin } : {}),
            ...(selfStamp?.scheduledJobs ? { scheduledJobs: selfStamp.scheduledJobs } : {}),
            ...(selfStamp?.scheduledJobMakers ? { scheduledJobMakers: selfStamp.scheduledJobMakers } : {}),
            text: buildOpenWaitText(tell),
            rollupKey: `open-wait:${sessionKey}`,
            modelContextLimit: 1,
            data: {
              ...dataOf(sessionKey, tell, "self", writerIsHarness),
              ...(selfStamp?.originRecorded ? { originRecorded: true } : {}),
            },
          },
        });
        // Stamped with the time before the turn was given, so the run it starts reads as begun after it.
        await deps.markTold(
          sessionKey,
          tell.map((wait) => wait.entryId),
          nowMs,
        );
        deliveredTell = tell;
        log().info(
          { evt: OPEN_WAIT_EVENTS.told, session: sessionKey, waits: tell.length },
          "turned open waits that nothing will wake back to their session",
        );
      }
    }
    let deliveredEscalate: CheckedWait[] = [];
    if (decision.escalate.length > 0 && leadKey) {
      const leadStamp = await resolveStamp(leadKey, [sessionKey]);
      const escalate = keepStillOpen(decision.escalate);
      if (escalate.length > 0) {
        const toldAt = Math.min(...escalate.map((wait) => marks.get(wait.entryId)?.toldAt ?? nowMs));
        await deps.deliver({
          sessionKey: leadKey,
          idempotencyKey: keyOf("open-wait-up", sessionKey, escalate),
          input: {
            kind: "system",
            type: OPEN_WAIT_TYPE,
            ...(leadStamp?.origin ? { origin: leadStamp.origin } : {}),
            ...(leadStamp?.scheduledJobs ? { scheduledJobs: leadStamp.scheduledJobs } : {}),
            ...(leadStamp?.scheduledJobMakers ? { scheduledJobMakers: leadStamp.scheduledJobMakers } : {}),
            text: buildOpenWaitEscalationText({
              sessionKey,
              ...(row.label ? { label: row.label } : {}),
              toldAt,
              waits: escalate,
            }),
            // One line per session below in the manager's context: a newer one about it supersedes the older.
            rollupKey: `open-wait-up:${sessionKey}`,
            modelContextLimit: 1,
            data: {
              ...dataOf(sessionKey, escalate, "manager", writerIsHarness),
              ...(leadStamp?.originRecorded ? { originRecorded: true } : {}),
            },
          },
        });
        await deps.markEscalated(
          sessionKey,
          escalate.map((wait) => wait.entryId),
          nowMs,
        );
        deliveredEscalate = escalate;
        log().info(
          { evt: OPEN_WAIT_EVENTS.escalated, session: sessionKey, lead: leadKey, waits: escalate.length },
          "told a manager of open waits its session did not settle",
        );
      }
    }
    return { tell: deliveredTell, escalate: deliveredEscalate };
  } catch (error) {
    log().warn(
      { evt: OPEN_WAIT_EVENTS.failed, session: sessionKey, error: String(error) },
      "could not check the session's open waits",
    );
    return none;
  }
}
