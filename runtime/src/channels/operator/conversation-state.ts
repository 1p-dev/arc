/**
 * Bounded, zero-DB-per-event conversation-state observer for unified inbox entries.
 *
 * When the operator writes in an entry's reply field (`operator.replyToRequest`),
 * the entry records `replyTurnAt` and `replyTurnRunId` and adds its reply-target
 * session to an in-memory map (`waitingBySession`).
 *
 * `createAgentEventHandler` fires for every event of every run across all sessions
 * on the instance. The observer hooks here do:
 *   - ONE `Map.get(normalizedSessionKey)` on every event;
 *   - ZERO SQLite reads/writes when that session has no open reply turn.
 *
 * Only when a tracked session finishes a visible assistant reply (`onChatReplyFinal`)
 * whose `runId` matches the entry's recorded `replyTurnRunId` (so an unrelated run
 * finishing ahead of our queued follow-up turn never prematurely flips the state)
 * does it stamp `agentRepliedAt` in `operator_requests`, make a waiting entry unread again,
 * and drop the entry from memory.
 *
 * On boot (`loadOpenOperatorReplyTurns`), one indexed query over the partial index
 * `idx_operator_requests_reply_waiting` hydrates any open reply turns that survived a restart.
 */

import { emitArcChanged } from "../../arc-live/events.js";
import { getPrimaryContact, MAIN_LIST_ID } from "../../flowdown/runtime/contacts.js";
import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { INBOX_NO_REPLY_YET_MS, type InboxConversationState } from "./entry-fields.js";
import type { OperatorRequestSource } from "./registry.js";
import {
  operatorRequestCanReply,
  operatorRequestSameAgentReplyTarget,
  settleHeldInboxRepliesForEntry,
} from "./request-entries.js";

/** Maximum number of open reply turns held in the in-memory observer map (and loaded at boot). */
export const MAX_TRACKED_OPEN_REPLY_TURNS = 500;

/**
 * Boot-hydration SQL for open reply turns. Uses unary `+status` and `+noticeUnread`
 * so SQLite always seeks the partial index `idx_operator_requests_reply_waiting`
 * (`WHERE replyTurnAt IS NOT NULL AND agentRepliedAt IS NULL`) in reverse order
 * with a hard cap (`LIMIT 500`) instead of scanning historical rows. Exported so
 * the `EXPLAIN QUERY PLAN` test pins the exact query.
 */
export const OPEN_REPLY_TURNS_SQL = `SELECT id, source, replyTo, replyTurnRunId
  FROM operator_requests
  WHERE replyTurnAt IS NOT NULL
    AND agentRepliedAt IS NULL
    AND replyTurnRunId IS NOT NULL
    AND (+status = 'pending' OR +noticeUnread = 1)
  ORDER BY replyTurnAt DESC
  LIMIT ${MAX_TRACKED_OPEN_REPLY_TURNS}`;

type ConversationObserverState = {
  /** Normalized reply-target sessionKey -> Set of open requestIds awaiting an agent reply. */
  waitingBySession: Map<string, Set<string>>;
  /** Reverse index requestId -> normalized sessionKey for O(1) removal on settle. */
  sessionByRequestId: Map<string, string>;
  /** Expected reply-turn runId per waiting requestId, so unrelated runs in a shared chat don't settle it. */
  runIdByRequestId: Map<string, string>;
  /** Currently active runIds belonging to tracked reply turns (start -> end). */
  activeRunsByRunId: Map<string, string>;
  /** Whether the boot hydration query has run for the current DB lifecycle. */
  hydrated: boolean;
};

const observerState = resolveGlobalSingleton<ConversationObserverState>(
  Symbol.for("player-one.operator-channel.conversation-state"),
  () => ({
    waitingBySession: new Map(),
    sessionByRequestId: new Map(),
    runIdByRequestId: new Map(),
    activeRunsByRunId: new Map(),
    hydrated: false,
  }),
);

function normalizeKey(sessionKey: string | undefined): string {
  return typeof sessionKey === "string" ? sessionKey.trim().toLowerCase() : "";
}

function trackWaitingEntry(requestId: string, sessionKey: string, runId?: string): void {
  const key = normalizeKey(sessionKey);
  const trimmedRunId = runId?.trim();
  if (!requestId || !key || !trimmedRunId) {
    return;
  }
  // Evict oldest tracked entries if at capacity so the map stays strictly bounded.
  if (!observerState.sessionByRequestId.has(requestId)) {
    while (observerState.sessionByRequestId.size >= MAX_TRACKED_OPEN_REPLY_TURNS) {
      const oldestId = observerState.sessionByRequestId.keys().next().value;
      if (!oldestId) {
        break;
      }
      forgetOperatorReplyTurn(oldestId);
    }
  }
  const previous = observerState.sessionByRequestId.get(requestId);
  if (previous && previous !== key) {
    const prevSet = observerState.waitingBySession.get(previous);
    if (prevSet) {
      prevSet.delete(requestId);
      if (prevSet.size === 0) {
        observerState.waitingBySession.delete(previous);
      }
    }
  }
  let set = observerState.waitingBySession.get(key);
  if (!set) {
    set = new Set();
    observerState.waitingBySession.set(key, set);
  }
  set.add(requestId);
  // Refresh insertion order so recently updated entries stay newest.
  observerState.sessionByRequestId.delete(requestId);
  observerState.sessionByRequestId.set(requestId, key);
  observerState.runIdByRequestId.set(requestId, trimmedRunId);
}

/**
 * Hydrate `waitingBySession` once at gateway boot using the partial index
 * `idx_operator_requests_reply_waiting`. Safe to call repeatedly.
 */
export function loadOpenOperatorReplyTurns(): number {
  observerState.waitingBySession.clear();
  observerState.sessionByRequestId.clear();
  observerState.runIdByRequestId.clear();
  observerState.activeRunsByRunId.clear();
  try {
    const db = getOrchestrationDb();
    const rows = db.prepare(OPEN_REPLY_TURNS_SQL).all() as Array<{
      id: string;
      source: string;
      replyTo: string | null;
      replyTurnRunId: string | null;
    }>;
    for (const row of rows) {
      let source: OperatorRequestSource;
      try {
        source = JSON.parse(row.source) as OperatorRequestSource;
      } catch {
        continue;
      }
      const target = operatorRequestSameAgentReplyTarget({ source, replyTo: row.replyTo ?? undefined });
      if (target && row.replyTurnRunId?.trim()) {
        trackWaitingEntry(row.id, target, row.replyTurnRunId.trim());
      }
    }
    observerState.hydrated = true;
    return observerState.sessionByRequestId.size;
  } catch {
    observerState.hydrated = false;
    return 0;
  }
}

/** Record in memory that an entry now has an open operator reply turn awaiting assistant output. */
export function noteOperatorReplyTurnStarted(params: { requestId: string; sessionKey: string; runId?: string }): void {
  const key = normalizeKey(params.sessionKey);
  if (!key) {
    return;
  }
  trackWaitingEntry(params.requestId, key, params.runId);
  if (params.runId?.trim()) {
    observerState.activeRunsByRunId.set(params.runId.trim(), key);
  }
}

/** Remove an entry from the open reply-turn map (called when it settles or is dismissed). */
export function forgetOperatorReplyTurn(requestId: string): void {
  const key = observerState.sessionByRequestId.get(requestId);
  observerState.runIdByRequestId.delete(requestId);
  if (!key) {
    return;
  }
  observerState.sessionByRequestId.delete(requestId);
  const set = observerState.waitingBySession.get(key);
  if (set) {
    set.delete(requestId);
    if (set.size === 0) {
      observerState.waitingBySession.delete(key);
    }
  }
}

type RunProgress = { type: string; chatId: string; runId: string; outcome?: string };
/**
 * O(1) run-progress hook wired into `createAgentEventHandler.onRunProgress`.
 * Never touches SQLite. Non-tracked sessions return on a single `Map.get` miss.
 */
export function observeOperatorReplyRunProgress(event: RunProgress): void {
  const key = normalizeKey(event.chatId);
  if (!key) {
    return;
  }
  const waiting = observerState.waitingBySession.get(key);
  if (!waiting || waiting.size === 0) {
    if (event.type === "end" && event.runId) {
      observerState.activeRunsByRunId.delete(event.runId);
    }
    return;
  }
  if (event.type === "start" && event.runId) {
    observerState.activeRunsByRunId.set(event.runId, key);
  } else if (event.type === "end" && event.runId) {
    observerState.activeRunsByRunId.delete(event.runId);
    if (event.outcome === "failed" && [...waiting].some((i) => observerState.runIdByRequestId.get(i) === event.runId)) {
      try {
        const sql = "UPDATE operator_requests SET replyRefusedAt=? WHERE replyTurnRunId=? AND agentRepliedAt IS NULL";
        const res = getOrchestrationDb()
          .prepare(sql)
          .run(...sqlParams(new Date().toISOString(), event.runId));
        if (Number(res.changes) > 0) {
          emitArcChanged({ what: "session", sessionKey: event.chatId.trim(), reason: "question" });
        }
      } catch {}
    }
  }
}

/** The primary operator's contact id, or null without one. A failed lookup never costs the reply its stamp. */
function primaryOperatorContactId(): string | null {
  try {
    return getPrimaryContact({ listId: MAIN_LIST_ID }, "operator")?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Stamps the agent's reply and, in the same write, makes the entry unread again, so its dot and the Inbox's badge
 * come back. Only an entry that still waits for the primary operator turns unread: `noticeUnread` alone keeps a
 * settled row in the Waiting list, so setting it there would bring the row back. A row with no recipient is the
 * primary operator's (`resolveAskRecipient` in registry.ts).
 */
const STAMP_AGENT_REPLY_SQL = `UPDATE operator_requests
  SET agentRepliedAt = ?, replyRefusedAt = NULL,
      noticeUnread = CASE
        WHEN status = 'pending'
          AND heldUntil IS NULL
          AND pendingDismissAt IS NULL
          AND (deadline IS NULL OR deadline > ?)
          AND (recipientContactId IS NULL OR recipientContactId = ?)
        THEN 1
        ELSE noticeUnread
      END
  WHERE id = ?
    AND replyTurnAt IS NOT NULL
    AND agentRepliedAt IS NULL
    AND replyTurnAt <= ?`;

/**
 * Bounded assistant-output hook wired into `createAgentEventHandler.onChatReplyFinal`.
 *
 * For any session without an open reply turn: one `Map.get` miss, zero DB work.
 * For a tracked session with non-empty, non-aborted assistant output: matches
 * by `runId` when recorded on the entry so an unrelated run finishing in the
 * same chat never prematurely marks a queued reply turn as answered.
 */
export function observeOperatorReplyAssistantOutput(params: {
  sessionKey: string;
  runId?: string;
  text: string;
  aborted?: boolean;
  repliedAt?: string;
}): number {
  if (params.aborted === true || !params.text.trim()) {
    return 0;
  }
  const key = normalizeKey(params.sessionKey);
  if (!key) {
    return 0;
  }
  const waiting = observerState.waitingBySession.get(key);
  if (!waiting || waiting.size === 0) {
    return 0;
  }
  // Fail closed on runId: both the incoming chat event and the waiting entry
  // MUST carry a non-empty runId and they MUST match exactly.
  const eventRunId = params.runId?.trim();
  if (!eventRunId) {
    return 0;
  }
  const matchingIds: string[] = [];
  for (const id of waiting) {
    const expectedRunId = observerState.runIdByRequestId.get(id);
    if (!expectedRunId || expectedRunId !== eventRunId) {
      continue;
    }
    matchingIds.push(id);
  }
  if (matchingIds.length === 0) {
    return 0;
  }
  const repliedAt = params.repliedAt ?? new Date().toISOString();
  let stamped = 0;
  try {
    const db = getOrchestrationDb();
    const stmt = db.prepare(STAMP_AGENT_REPLY_SQL);
    const operatorContactId = primaryOperatorContactId();
    for (const id of matchingIds) {
      const changes = Number(stmt.run(...sqlParams(repliedAt, repliedAt, operatorContactId, id, repliedAt)).changes);
      if (changes > 0) {
        stamped += 1;
      }
      forgetOperatorReplyTurn(id);
    }
  } catch {
    // Best-effort observer: never disrupt chat finalization.
    return 0;
  }
  if (eventRunId) {
    observerState.activeRunsByRunId.delete(eventRunId);
  }
  if (stamped > 0) {
    emitArcChanged({ what: "session", sessionKey: params.sessionKey.trim(), reason: "question" });
  }
  return stamped;
}

/**
 * Mark an entry unread (when still open for a reply, or answered for a held
 * answer) and broadcast `arc.changed` when a reply or answer is held on
 * terminal failure.
 */
export async function noteOperatorInboxRowHeld(params: {
  requestId: string;
  sessionKey: string;
  kind: "reply" | "answer";
}): Promise<void> {
  const requestId = params.requestId.trim();
  const sessionKey = params.sessionKey.trim();
  if (!requestId) {
    return;
  }
  forgetOperatorReplyTurn(requestId);
  let settleSilentlyHeld = false;
  try {
    const db = getOrchestrationDb();
    const nowIso = new Date().toISOString();
    const operatorContactId = primaryOperatorContactId();
    if (params.kind === "answer") {
      db.prepare(
        `UPDATE operator_requests
            SET noticeUnread = 1
          WHERE id = ?
            AND status = 'answered'
            AND heldUntil IS NULL
            AND pendingDismissAt IS NULL
            AND (recipientContactId IS NULL OR recipientContactId = ?)`,
      ).run(...sqlParams(requestId, operatorContactId));
    } else {
      const { changes } = db
        .prepare(
          `UPDATE operator_requests
              SET noticeUnread = 1
            WHERE id = ?
              AND ((status = 'pending' AND (deadline IS NULL OR deadline > ?)) OR noticeUnread = 1)
              AND heldUntil IS NULL
              AND pendingDismissAt IS NULL
              AND (recipientContactId IS NULL OR recipientContactId = ?)`,
        )
        .run(...sqlParams(requestId, nowIso, operatorContactId));
      if (Number(changes) === 0) {
        settleSilentlyHeld = !db
          .prepare(
            "SELECT 1 FROM operator_requests WHERE id = ? AND (heldUntil IS NOT NULL OR pendingDismissAt IS NOT NULL)",
          )
          .get(...sqlParams(requestId));
      }
    }
  } catch {
    // Best-effort observer: never disrupt queue delivery.
  }
  if (settleSilentlyHeld) {
    await settleHeldInboxRepliesForEntry({ requestId, includeAnswers: false });
  }
  if (sessionKey) {
    emitArcChanged({ what: "session", sessionKey, reason: "question" });
  }
}

/** Notify open Inbox views when an entry's reply or answer parks for an outage/cooldown retry. */
export function noteOperatorInboxRowWaiting(params: { sessionKey: string }): void {
  const sessionKey = params.sessionKey.trim();
  if (sessionKey) {
    emitArcChanged({ what: "session", sessionKey, reason: "question" });
  }
}

/**
 * Synchronise an open entry's `replyTurnRunId`, `replyTurnAt`, and thread
 * pointer right before an Inbox reply turn dispatches. Heals a crash between
 * `1p.db` (`retryHeldInboxItem`) and `orchestration.db`, and keeps
 * `conversationState` on `"answering"` during outage retry probes after 10 min.
 */
export function syncOperatorReplyTurnDispatch(params: {
  requestId: string;
  sessionKey: string;
  idempotencyKey: string;
  runId: string;
  nowIso?: string;
}): void {
  const requestId = params.requestId.trim();
  const sessionKey = params.sessionKey.trim();
  const runId = params.runId.trim();
  if (!requestId || !sessionKey || !runId) {
    return;
  }
  const nowIso = params.nowIso ?? new Date().toISOString();
  try {
    const db = getOrchestrationDb();
    const row = db
      .prepare(
        `SELECT status, noticeUnread, pendingDismissAt, replyTurnRunId, thread FROM operator_requests WHERE id = ?`,
      )
      .get(...sqlParams(requestId)) as
      | {
          status?: string;
          noticeUnread?: number | null;
          pendingDismissAt?: string | null;
          replyTurnRunId?: string | null;
          thread?: string | null;
        }
      | undefined;
    if (!row || row.pendingDismissAt || (row.status !== "pending" && row.noticeUnread !== 1)) {
      return;
    }
    let nextThreadJson = row.thread ?? null;
    if (row.thread) {
      try {
        const parsed = JSON.parse(row.thread) as Array<Record<string, unknown>>;
        if (Array.isArray(parsed)) {
          let changed = false;
          const updated = parsed.map((pointer) => {
            if (pointer && typeof pointer === "object" && pointer.userMessageId === params.idempotencyKey) {
              if (pointer.runId !== runId) {
                changed = true;
                return { ...pointer, runId, at: nowIso };
              }
            }
            return pointer;
          });
          if (changed) {
            nextThreadJson = JSON.stringify(updated);
          }
        }
      } catch {
        // Leave thread JSON untouched if malformed.
      }
    }
    db.prepare(
      `UPDATE operator_requests
          SET replyTurnAt = ?, replyTurnRunId = ?, agentRepliedAt = NULL, replyRefusedAt = NULL, thread = ?
        WHERE id = ? AND (status = 'pending' OR noticeUnread = 1) AND pendingDismissAt IS NULL`,
    ).run(...sqlParams(nowIso, runId, nextThreadJson, requestId));
    noteOperatorReplyTurnStarted({ requestId, sessionKey, runId });
  } catch {
    // Best-effort sync: never block turn dispatch.
  }
}

/** Clear `noticeUnread` on an answered entry once its last held answer settles. */
export function noteOperatorInboxRowSettled(params: {
  requestId: string;
  sessionKey: string;
  kind: "reply" | "answer";
  hasMoreHeld: boolean;
}): void {
  const requestId = params.requestId.trim();
  const sessionKey = params.sessionKey.trim();
  if (!requestId) {
    return;
  }
  if (params.kind === "answer" && !params.hasMoreHeld) {
    try {
      const db = getOrchestrationDb();
      db.prepare(`UPDATE operator_requests SET noticeUnread = 0 WHERE id = ? AND status = 'answered'`).run(
        ...sqlParams(requestId),
      );
    } catch {
      // Best-effort observer.
    }
    if (sessionKey) {
      emitArcChanged({ what: "session", sessionKey, reason: "question" });
    }
  }
}

/**
 * Compute the entry's UI conversation state from its stored timestamps, reply
 * capability, and any held/waiting rows in `session_input_queue`:
 *   - One or more held rows (`state === "held"`): `"not_delivered"`.
 *   - One or more waiting rows (`state === "waiting"` on outage/cooldown): `"answering"`.
 *   - No reply-capable target (buttons-only entry): `undefined`.
 *   - No operator reply turn sent yet (`!replyTurnAt`): `undefined`.
 *   - Agent produced assistant output at or after `replyTurnAt`: `"replied"`.
 *   - No assistant output 10 minutes after `replyTurnAt`: `"no_reply_yet"`.
 *   - Otherwise (within window while turn is running / awaiting reply): `"answering"`.
 */
export function computeOperatorConversationState(
  request: {
    source: OperatorRequestSource;
    status?: string;
    replyTo?: string;
    replyTurnAt?: string;
    replyTurnRunId?: string;
    agentRepliedAt?: string;
    replyRefusedAt?: string;
  },
  nowMs: number = Date.now(),
  opts?: { hasHeldReply?: boolean; hasWaitingReply?: boolean },
): InboxConversationState | undefined {
  if (opts?.hasHeldReply === true) {
    return "not_delivered";
  }
  if (opts?.hasWaitingReply === true) {
    return "answering";
  }
  if (!operatorRequestCanReply(request)) {
    return undefined;
  }
  if (!request.replyTurnAt) {
    return undefined;
  }
  const replyTurnMs = Date.parse(request.replyTurnAt);
  if (!Number.isFinite(replyTurnMs)) {
    return undefined;
  }
  if (request.agentRepliedAt) {
    const repliedMs = Date.parse(request.agentRepliedAt);
    if (Number.isFinite(repliedMs) && repliedMs >= replyTurnMs) {
      return "replied";
    }
  }
  if ((!request.status || request.status === "pending") && Date.parse(request.replyRefusedAt ?? "") >= replyTurnMs) {
    return "refused";
  }
  if (nowMs - replyTurnMs >= INBOX_NO_REPLY_YET_MS) {
    return "no_reply_yet";
  }
  return "answering";
}

/** Inspect how many sessions/entries are currently tracked in memory (for diagnostics & tests). */
export function operatorConversationObserverStats(): {
  trackedSessions: number;
  trackedEntries: number;
  activeRuns: number;
} {
  return {
    trackedSessions: observerState.waitingBySession.size,
    trackedEntries: observerState.sessionByRequestId.size,
    activeRuns: observerState.activeRunsByRunId.size,
  };
}

/** Reset observer state (tests only). */
export function resetOperatorConversationStateForTests(): void {
  observerState.waitingBySession.clear();
  observerState.sessionByRequestId.clear();
  observerState.runIdByRequestId.clear();
  observerState.activeRunsByRunId.clear();
  observerState.hydrated = false;
}
