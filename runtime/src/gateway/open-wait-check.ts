import { createHash } from "node:crypto";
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
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import type { PendingReason } from "../agents/session-pending-work.js";
import { getOperatorRequest } from "../channels/operator/registry.js";
import { getEndpointById } from "../infra/webhook-endpoints.js";
import { getJournalDb, runJournalDbWrite } from "../journal/database.js";
import {
  markOpenWaitsEscalated,
  markOpenWaitsTold,
  readOpenWaitMarks,
  readOpenWaits,
  readTaskStatus,
  type OpenWait,
  type OpenWaitMark,
} from "../journal/open-waits.js";
import { inWriteTransaction } from "../journal/write-entry.js";
import { listActiveLockRows } from "../locks/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { SESSION_NOTICE_KIND, sessionNoticeTarget } from "../run-notice/mint.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { gatewaySessionEndDeps } from "./session-end-notices.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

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
};

function readSafely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

const ALIVE: WaitLiveness = { alive: true };

/** A wait naming another store's thing, read there. Exported for tests. */
export function storeLiveness(sessionKey: string, wait: OpenWait, nowMs: number): WaitLiveness {
  const named = wait.waitsOn;
  if (!named) {
    return { alive: false, why: "unnamed" };
  }
  switch (named.kind) {
    case "session": {
      const row = loadSessionEntry(named.ref).entry;
      if (!row) {
        return { alive: false, why: "missing" };
      }
      return row.sessionId && isChatGenerationTrashed(named.ref, row.sessionId)
        ? { alive: false, why: "ended" }
        : ALIVE;
    }
    case "task": {
      const status = readTaskStatus(getJournalDb(), named.ref, wait.project);
      if (status === null) {
        return { alive: false, why: "missing" };
      }
      return status === "completed" || status === "stopped" || status === "failed"
        ? { alive: false, why: "ended" }
        : ALIVE;
    }
    case "run": {
      const endpoint = getEndpointById(named.ref);
      if (!endpoint || endpoint.kind !== SESSION_NOTICE_KIND || sessionNoticeTarget(endpoint) !== sessionKey) {
        return { alive: false, why: "missing" };
      }
      if (endpoint.revokedAt !== null || endpoint.fireCount > 0) {
        return { alive: false, why: "ended" };
      }
      return endpoint.expiresAt !== null && endpoint.expiresAt <= nowMs ? { alive: false, why: "passed" } : ALIVE;
    }
    case "question": {
      const request = getOperatorRequest(named.ref);
      if (!request) {
        return { alive: false, why: "missing" };
      }
      return request.status === "pending" ? ALIVE : { alive: false, why: "ended" };
    }
    case "lock":
      return listActiveLockRows(named.ref).some((row) => row.sessionKey === sessionKey)
        ? ALIVE
        : { alive: false, why: "missing" };
    default:
      return ALIVE;
  }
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
    liveness: (sessionKey, wait, nowMs) => readSafely(() => storeLiveness(sessionKey, wait, nowMs), ALIVE),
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

function dataOf(sessionKey: string, waits: readonly CheckedWait[], to: "self" | "manager") {
  return {
    sessionKey,
    to,
    entryIds: waits.map((wait) => wait.entryId),
    taskIds: waits.map((wait) => wait.taskId),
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
  params: { sessionKey: string; row: SessionEndRow; runStartedAt?: number },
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
      pending: await deps.pendingWork(sessionKey, row),
      runStartedAt: params.runStartedAt,
      // A manager that is gone or halted is told nothing: it reads nothing until it is sent on.
      hasManager: Boolean(leadKey && leadRow && typeof leadRow.haltedAt !== "number"),
    });
    if (decision.tell.length > 0) {
      await deps.deliver({
        sessionKey,
        idempotencyKey: keyOf("open-wait", sessionKey, decision.tell),
        input: {
          kind: "system",
          type: OPEN_WAIT_TYPE,
          text: buildOpenWaitText(decision.tell),
          rollupKey: `open-wait:${sessionKey}`,
          modelContextLimit: 1,
          data: dataOf(sessionKey, decision.tell, "self"),
        },
      });
      // Stamped with the time before the turn was given, so the run it starts reads as begun after it.
      await deps.markTold(
        sessionKey,
        decision.tell.map((wait) => wait.entryId),
        nowMs,
      );
      log().info(
        { evt: OPEN_WAIT_EVENTS.told, session: sessionKey, waits: decision.tell.length },
        "turned open waits that nothing will wake back to their session",
      );
    }
    if (decision.escalate.length > 0 && leadKey) {
      const toldAt = Math.min(...decision.escalate.map((wait) => marks.get(wait.entryId)?.toldAt ?? nowMs));
      await deps.deliver({
        sessionKey: leadKey,
        idempotencyKey: keyOf("open-wait-up", sessionKey, decision.escalate),
        input: {
          kind: "system",
          type: OPEN_WAIT_TYPE,
          text: buildOpenWaitEscalationText({
            sessionKey,
            ...(row.label ? { label: row.label } : {}),
            toldAt,
            waits: decision.escalate,
          }),
          // One line per session below in the manager's context: a newer one about it supersedes the older.
          rollupKey: `open-wait-up:${sessionKey}`,
          modelContextLimit: 1,
          data: dataOf(sessionKey, decision.escalate, "manager"),
        },
      });
      await deps.markEscalated(
        sessionKey,
        decision.escalate.map((wait) => wait.entryId),
        nowMs,
      );
      log().info(
        { evt: OPEN_WAIT_EVENTS.escalated, session: sessionKey, lead: leadKey, waits: decision.escalate.length },
        "told a manager of open waits its session did not settle",
      );
    }
    return decision;
  } catch (error) {
    log().warn(
      { evt: OPEN_WAIT_EVENTS.failed, session: sessionKey, error: String(error) },
      "could not check the session's open waits",
    );
    return none;
  }
}
