// CRUD + sweep for the pending_asks table.
//
// See private-repo/1p/plans/runtime/PLAN.md § 6 for the data model and timer
// semantics. This module is the only place that writes the row;
// touch/extend/complete/fail go through here so the deadlines stay
// consistent.

import { randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import {
  getOrchestrationDb as getDb,
  runOrchestrationWrite,
  sqlParams,
} from "../../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { NON_TERMINAL_RUN_STATUSES } from "../store/runs.js";
import { type AskKind, type FlowEvent, type PendingAsk, type PendingAskStatus } from "./types.js";

const TERMINAL_ASK_STATUSES: readonly PendingAskStatus[] = ["completed", "timed_out", "cancelled", "failed"];
const TERMINAL_ASK_STATUS_SQL = TERMINAL_ASK_STATUSES.map((status) => `'${status}'`).join(",");

export type PendingAskTerminalHook = (ask: PendingAsk) => void | Promise<void>;
export type PendingAskCompletedHook = (ask: PendingAsk) => void | Promise<void>;

const terminalHooks = resolveGlobalSingleton(
  Symbol.for("player-one.flowdown.pending-asks.terminal-hooks"),
  () => new Map<string, PendingAskTerminalHook>(),
);

const completedHooks = resolveGlobalSingleton(
  Symbol.for("player-one.flowdown.pending-asks.completed-hooks"),
  () => new Map<string, PendingAskCompletedHook>(),
);

/**
 * Register a callback invoked whenever a pending ask transitions from open to
 * a non-completed terminal state (`cancelled`, `failed`, or `timed_out`).
 * Keyed by `id` so repeated registrations in boot or tests overwrite cleanly.
 */
export function registerPendingAskTerminalHook(id: string, hook: PendingAskTerminalHook): void {
  terminalHooks.set(id, hook);
}

/**
 * Register a callback invoked whenever a pending ask transitions from a
 * non-terminal state to `completed`. Keyed by `id` so repeated registrations
 * overwrite cleanly.
 */
export function registerPendingAskCompletedHook(id: string, hook: PendingAskCompletedHook): void {
  completedHooks.set(id, hook);
}

function notifyTerminalHooks(ask: PendingAsk | null): void {
  if (!ask) {
    return;
  }
  for (const hook of terminalHooks.values()) {
    try {
      const maybePromise = hook(ask);
      if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(maybePromise).catch(() => {
          // Cleanup hooks are best-effort and must never fail ask state writes.
        });
      }
    } catch {
      // Cleanup hooks are best-effort and must never fail ask state writes.
    }
  }
}

/**
 * Run all registered completed hooks for a newly completed ask, awaiting async
 * hooks and isolating failures so callers (such as `completeAskWithReply`) can
 * guarantee linked inbox rows are settled before returning.
 */
export async function runPendingAskCompletedHooks(ask: PendingAsk | null): Promise<void> {
  if (!ask) {
    return;
  }
  for (const hook of completedHooks.values()) {
    try {
      await hook(ask);
    } catch {
      // Sync hooks are best-effort and must never fail ask completion.
    }
  }
}

// ---------------------------------------------------------------------------
// The idle timer rule
// ---------------------------------------------------------------------------

/**
 * Whether an ask has an idle timer at all. Only a positive idle timeout does:
 * zero, a negative value or none means the ask has no idle deadline, and only
 * its hard deadline can reap it. Agent and flow asks work that way (nothing
 * about a child flow or an agent reply is "conversation activity" that could
 * reset an idle timer), and a human ask does when its caller passes 0.
 *
 * `IDLE_TIMER_ON_SQL` is the same rule for queries over the table. Both read
 * the stored `idleTimeoutMs`, never `idleDeadline`, so rows written before this
 * rule existed (idle 0 with the idle deadline at the creation time) follow it
 * too.
 */
export function hasIdleTimer(idleTimeoutMs: number | null | undefined): idleTimeoutMs is number {
  return typeof idleTimeoutMs === "number" && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0;
}

const IDLE_TIMER_ON_SQL = "idleTimeoutMs > 0";

// ---------------------------------------------------------------------------
// Row <-> object marshalling
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function rowToAsk(row: Row): PendingAsk {
  return {
    correlationId: String(row.correlationId),
    kind: String(row.kind) as AskKind,
    ownerRunId: String(row.ownerRunId),
    ownerStep: (row.ownerStep as string | null) ?? null,
    mediatorSessionKey: (row.mediatorSessionKey as string | null) ?? null,
    target: JSON.parse(String(row.target)),
    goal: (row.goal as string | null) ?? null,
    schema: JSON.parse(String(row.schema)),
    status: String(row.status) as PendingAskStatus,
    idleTimeoutMs: Number(row.idleTimeoutMs),
    hardTimeoutMs: Number(row.hardTimeoutMs),
    idleDeadline: String(row.idleDeadline),
    hardDeadline: String(row.hardDeadline),
    extendedByMs: Number(row.extendedByMs),
    lastActivityAt: String(row.lastActivityAt),
    resultPayload: row.resultPayload == null ? null : JSON.parse(textFromUnknown(row.resultPayload)),
    failureReason: (row.failureReason as string | null) ?? null,
    metadata: row.metadata == null ? null : JSON.parse(textFromUnknown(row.metadata)),
    createdAt: String(row.createdAt),
    completedAt: (row.completedAt as string | null) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export interface CreateAskParams {
  /** Caller-supplied stable id; if absent, a fresh one is minted. */
  correlationId?: string;
  kind: AskKind;
  ownerRunId: string;
  ownerStep?: string | null;
  mediatorSessionKey?: string | null;
  target: Record<string, unknown>;
  goal?: string | null;
  schema: Record<string, unknown>;
  /** Absent, zero or negative: no idle timer (`hasIdleTimer`). */
  idleTimeoutMs?: number;
  hardTimeoutMs: number;
  metadata?: Record<string, unknown> | null;
}

export function createAsk(params: CreateAskParams): PendingAsk {
  const correlationId = params.correlationId ?? `cor_${ulid()}`;
  const now = nowIso();
  const idleTimeoutMs = hasIdleTimer(params.idleTimeoutMs) ? params.idleTimeoutMs : 0;
  const hardDeadline = isoFromOffset(params.hardTimeoutMs);
  // The column is NOT NULL. Without an idle timer it holds the hard deadline,
  // the latest the ask can live, so a reader that shows it never shows an ask
  // as idle-due from the moment it was made.
  const idleDeadline = idleTimeoutMs > 0 ? isoFromOffset(idleTimeoutMs) : hardDeadline;

  // Idempotent: if a row already exists for this correlationId and is still
  // open, return it as-is rather than creating a duplicate.
  const existing = getAskByCorrelationId(correlationId);
  if (existing) {
    return existing;
  }

  getDb()
    .prepare(
      `INSERT INTO pending_asks (
        correlationId, kind, ownerRunId, ownerStep, mediatorSessionKey,
        target, goal, schema, status,
        idleTimeoutMs, hardTimeoutMs, idleDeadline, hardDeadline,
        extendedByMs, lastActivityAt,
        resultPayload, failureReason, metadata,
        createdAt, completedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, NULL)`,
    )
    .run(
      ...sqlParams(
        correlationId,
        params.kind,
        params.ownerRunId,
        params.ownerStep ?? null,
        params.mediatorSessionKey ?? null,
        JSON.stringify(params.target),
        params.goal ?? null,
        JSON.stringify(params.schema),
        idleTimeoutMs,
        params.hardTimeoutMs,
        idleDeadline,
        hardDeadline,
        now,
        params.metadata == null ? null : JSON.stringify(params.metadata),
        now,
      ),
    );

  return getAskByCorrelationId(correlationId)!;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export function getAskByCorrelationId(correlationId: string): PendingAsk | null {
  const row = getDb().prepare("SELECT * FROM pending_asks WHERE correlationId = ?").get(correlationId) as
    | Row
    | undefined;
  return row ? rowToAsk(row) : null;
}

export function listAsks(filter: {
  ownerRunId?: string;
  mediatorSessionKey?: string;
  status?: PendingAskStatus;
  limit?: number;
}): PendingAsk[] {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (filter.ownerRunId) {
    clauses.push("ownerRunId = ?");
    args.push(filter.ownerRunId);
  }
  if (filter.mediatorSessionKey) {
    clauses.push("mediatorSessionKey = ?");
    args.push(filter.mediatorSessionKey);
  }
  if (filter.status) {
    clauses.push("status = ?");
    args.push(filter.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const rows = getDb()
    .prepare(`SELECT * FROM pending_asks ${where} ORDER BY createdAt DESC LIMIT ${limit}`)
    .all(...args) as Row[];
  return rows.map(rowToAsk);
}

/**
 * Return all non-terminal `human` asks that name the given session as
 * their mediator. Used by Pattern A:
 *   - the before_prompt_build hook to render PENDING_FLOW_ASKS, and
 *   - the complete_ask/fail_ask/touch/extend tools to scope-check the
 *     calling session against the ask's owner before mutating state.
 */
export function listOpenAsksForMediator(mediatorSessionKey: string): PendingAsk[] {
  if (!mediatorSessionKey) {
    return [];
  }
  const rows = getDb()
    .prepare(
      `SELECT * FROM pending_asks
         WHERE mediatorSessionKey = ?
           AND kind = 'human'
           AND status NOT IN (${TERMINAL_ASK_STATUS_SQL})
         ORDER BY createdAt ASC
         LIMIT 50`,
    )
    .all(mediatorSessionKey) as Row[];
  return rows.map(rowToAsk);
}

/**
 * Find an open `human` ask whose RESOLVED destination matches the
 * (channel, accountId, address) of an inbound message. Used by the
 * dispatcher to route an inbound channel.message into the awaiting
 * ask before firing any normal trigger flow on the same message.
 *
 * Returns the oldest open match (FIFO) so the first ask asked is the
 * first one resolved when a reply arrives — important when multiple
 * flows have asked the same person at the same time.
 *
 * Cardinality of open asks is low (tens, not thousands) so we scan
 * in JS rather than denormalising the resolved fields into columns.
 * If it becomes a hot path, add (channel, accountId, address) columns.
 */
export function findOpenAskAwaitingInboundFrom(params: {
  channel: string;
  accountId?: string | null;
  address: string;
  /**
   * Optional contactId the inbound's sender resolves to. When provided,
   * the matcher also accepts open asks whose resolved target belongs to
   * the same contact even if the channel address differs (multi-channel
   * contact replying from a different address than the one the ask was
   * sent to).
   */
  contactId?: string | null;
  /**
   * Optional body + subject of the inbound. When the reply carries a thread code
   * like `[FL2483]` (a flow tags its outbound BODY with one, and a reply that
   * quotes the original brings it back), and more than one open ask matches the
   * sender, we use the code to pick the RIGHT ask — so two campaigns to the same
   * contact with the same subject don't cross-talk. The code is read from the
   * body first, then the subject as a fallback. Without a code we keep the
   * address-first, oldest-wins behaviour, so every existing caller is unaffected.
   */
  text?: string | null;
  subject?: string | null;
}): PendingAsk | null {
  const channel = params.channel.trim().toLowerCase();
  const address = params.address.trim().toLowerCase();
  if (!channel || !address) {
    return null;
  }
  const accountId = params.accountId?.trim() ?? null;
  const contactId = params.contactId?.trim() ?? null;
  const inboundCode = subjectThreadCode(params.text) ?? subjectThreadCode(params.subject);
  const rows = getDb()
    .prepare(
      `SELECT * FROM pending_asks
         WHERE kind = 'human'
           AND status NOT IN (${TERMINAL_ASK_STATUS_SQL})
         ORDER BY createdAt ASC
         LIMIT 200`,
    )
    .all() as Row[];
  // Collect every open ask whose resolved target matches the sender (by exact
  // address — path A — or by shared contact across channels — path B), keeping
  // createdAt-ASC order so "oldest wins" still holds when nothing disambiguates.
  const candidates: PendingAsk[] = [];
  for (const row of rows) {
    const ask = rowToAsk(row);
    const targetObj = ask.target as {
      resolved?: { channel?: string; accountId?: string; address?: string; contactId?: string };
      resolvedDestinations?: Array<{ channel?: string; accountId?: string; address?: string; contactId?: string }>;
    };
    const destinations = [
      ...(targetObj?.resolved ? [targetObj.resolved] : []),
      ...(Array.isArray(targetObj?.resolvedDestinations) ? targetObj.resolvedDestinations : []),
    ];
    const matched = destinations.some((resolved) => {
      if (!resolved?.channel) {
        return false;
      }
      if (resolved.channel.toLowerCase() !== channel) {
        return false;
      }
      // accountId mismatch is OK if either side is null (some channels don't
      // multiplex accounts) but if both sides specify, they must match.
      if (accountId && resolved.accountId && resolved.accountId !== accountId) {
        return false;
      }
      const addrMatch = !!resolved.address && resolved.address.toLowerCase() === address;
      const contactMatch = !!contactId && !!resolved.contactId && resolved.contactId === contactId;
      return addrMatch || contactMatch;
    });
    if (matched) {
      candidates.push(ask);
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  // Disambiguate by thread code when the reply carries one and an ask shares it.
  // The ask's code lives in the outbound body it sent (ask.goal); fall back to a
  // code in its subject for flows that put it there instead.
  if (inboundCode && candidates.length > 1) {
    const byCode = candidates.find((a) => {
      const askCode =
        subjectThreadCode(a.goal) ?? subjectThreadCode((a.metadata as { subject?: unknown } | undefined)?.subject);
      return !!askCode && askCode === inboundCode;
    });
    if (byCode) {
      return byCode;
    }
  }
  return candidates[0];
}

const THREAD_CODE_RE = /\[([A-Za-z]{2,5}\d{2,6})\]/;

/**
 * Pull a bracketed thread code (e.g. `[FL2483]`) out of text (a body or subject).
 * Used to scope a reply to the campaign that sent it. Returns the code
 * upper-cased, or null when the text carries none.
 */
function subjectThreadCode(text?: unknown): string | null {
  if (typeof text !== "string") {
    return null;
  }
  const m = text.match(THREAD_CODE_RE);
  return m ? m[1].toUpperCase() : null;
}

// ---------------------------------------------------------------------------
// Touch / extend
// ---------------------------------------------------------------------------

export function touchIdleDeadline(correlationId: string): PendingAsk | null {
  const ask = getAskByCorrelationId(correlationId);
  if (!ask || isTerminalAskStatus(ask.status)) {
    return ask;
  }
  const now = nowIso();
  if (!hasIdleTimer(ask.idleTimeoutMs)) {
    // No idle timer to reset: the touch is still activity.
    getDb()
      .prepare("UPDATE pending_asks SET lastActivityAt = ? WHERE correlationId = ?")
      .run(...sqlParams(now, correlationId));
    return getAskByCorrelationId(correlationId);
  }
  const idleDeadline = isoFromOffset(ask.idleTimeoutMs);
  const cappedDeadline = idleDeadline < ask.hardDeadline ? idleDeadline : ask.hardDeadline;
  getDb()
    .prepare("UPDATE pending_asks SET idleDeadline = ?, lastActivityAt = ? WHERE correlationId = ?")
    .run(...sqlParams(cappedDeadline, now, correlationId));
  return getAskByCorrelationId(correlationId);
}

const MAX_EXTEND_PER_CALL_MS = 24 * 3600_000;
const MAX_EXTEND_TOTAL_MS = 7 * 24 * 3600_000;

export function extendHardDeadline(
  correlationId: string,
  addMs: number,
): { ok: true; ask: PendingAsk } | { ok: false; reason: string } {
  if (addMs <= 0) {
    return { ok: false, reason: "addMs_must_be_positive" };
  }
  if (addMs > MAX_EXTEND_PER_CALL_MS) {
    return { ok: false, reason: "addMs_over_per_call_cap" };
  }

  const ask = getAskByCorrelationId(correlationId);
  if (!ask) {
    return { ok: false, reason: "ask_not_found" };
  }
  if (isTerminalAskStatus(ask.status)) {
    return { ok: false, reason: "ask_already_terminal" };
  }
  if (ask.extendedByMs + addMs > MAX_EXTEND_TOTAL_MS) {
    return { ok: false, reason: "addMs_over_total_cap" };
  }

  const newHardDeadline = isoFromIso(ask.hardDeadline, addMs);
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE pending_asks
         SET hardDeadline = ?, extendedByMs = extendedByMs + ?, lastActivityAt = ?
         WHERE correlationId = ?`,
    )
    .run(...sqlParams(newHardDeadline, addMs, now, correlationId));
  const updated = getAskByCorrelationId(correlationId)!;
  return { ok: true, ask: updated };
}

// ---------------------------------------------------------------------------
// Status updates (for display)
// ---------------------------------------------------------------------------

export function setStatus(correlationId: string, status: PendingAskStatus): void {
  const ask = getAskByCorrelationId(correlationId);
  if (!ask || isTerminalAskStatus(ask.status)) {
    return;
  }
  getDb()
    .prepare("UPDATE pending_asks SET status = ?, lastActivityAt = ? WHERE correlationId = ?")
    .run(...sqlParams(status, nowIso(), correlationId));
}

// ---------------------------------------------------------------------------
// Completion paths
// ---------------------------------------------------------------------------

export function markCompleted(
  correlationId: string,
  resultPayload: Record<string, unknown>,
  options?: { deferHooks?: boolean },
): PendingAsk | null {
  const ask = getAskByCorrelationId(correlationId);
  if (!ask) {
    return null;
  }
  if (isTerminalAskStatus(ask.status)) {
    return ask;
  }
  const now = nowIso();
  const res = getDb()
    .prepare(
      `UPDATE pending_asks
         SET status = 'completed',
             resultPayload = ?,
             lastActivityAt = ?,
             completedAt = ?
         WHERE correlationId = ?
           AND status NOT IN (${TERMINAL_ASK_STATUS_SQL})`,
    )
    .run(...sqlParams(JSON.stringify(resultPayload), now, now, correlationId));
  const updated = getAskByCorrelationId(correlationId);
  if (Number(res.changes) > 0 && !options?.deferHooks) {
    void runPendingAskCompletedHooks(updated);
  }
  return updated;
}

export function markTimedOut(correlationId: string, reason: "idle" | "hard_deadline"): PendingAsk | null {
  const ask = getAskByCorrelationId(correlationId);
  if (!ask) {
    return null;
  }
  if (isTerminalAskStatus(ask.status)) {
    return ask;
  }
  const now = nowIso();
  const res = getDb()
    .prepare(
      `UPDATE pending_asks
         SET status = 'timed_out',
             failureReason = ?,
             lastActivityAt = ?,
             completedAt = ?
         WHERE correlationId = ?
           AND status NOT IN (${TERMINAL_ASK_STATUS_SQL})`,
    )
    .run(...sqlParams(reason, now, now, correlationId));
  const updated = getAskByCorrelationId(correlationId);
  if (Number(res.changes) > 0) {
    notifyTerminalHooks(updated);
  }
  return updated;
}

export function markFailed(correlationId: string, reason: string, detail?: Record<string, unknown>): PendingAsk | null {
  const ask = getAskByCorrelationId(correlationId);
  if (!ask) {
    return null;
  }
  if (isTerminalAskStatus(ask.status)) {
    return ask;
  }
  const now = nowIso();
  const res = getDb()
    .prepare(
      `UPDATE pending_asks
         SET status = 'failed',
             failureReason = ?,
             resultPayload = ?,
             lastActivityAt = ?,
             completedAt = ?
         WHERE correlationId = ?
           AND status NOT IN (${TERMINAL_ASK_STATUS_SQL})`,
    )
    .run(...sqlParams(reason, detail == null ? null : JSON.stringify({ reason, detail }), now, now, correlationId));
  const updated = getAskByCorrelationId(correlationId);
  if (Number(res.changes) > 0) {
    notifyTerminalHooks(updated);
  }
  return updated;
}

export function markCancelled(correlationId: string, reason: string): PendingAsk | null {
  const ask = getAskByCorrelationId(correlationId);
  if (!ask) {
    return null;
  }
  if (isTerminalAskStatus(ask.status)) {
    return ask;
  }
  const now = nowIso();
  const res = getDb()
    .prepare(
      `UPDATE pending_asks
         SET status = 'cancelled',
             failureReason = ?,
             lastActivityAt = ?,
             completedAt = ?
         WHERE correlationId = ?
           AND status NOT IN (${TERMINAL_ASK_STATUS_SQL})`,
    )
    .run(...sqlParams(reason, now, now, correlationId));
  const updated = getAskByCorrelationId(correlationId);
  if (Number(res.changes) > 0) {
    notifyTerminalHooks(updated);
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Sweep — find asks past their deadlines
// ---------------------------------------------------------------------------

/**
 * Return all non-terminal asks where either deadline has elapsed.
 * Sweep callers fire the timeout event + mark the row, in a transaction
 * with the dispatcher's wake-the-run logic.
 *
 * The idle deadline counts only for an ask with an idle timer
 * (`hasIdleTimer`). Without that guard every agent and flow ask, which is
 * created with idle 0, fell due as "idle" at the first sweep after it was
 * made, whatever its hard timeout said (#891).
 */
export function findDueTimeouts(): Array<{
  ask: PendingAsk;
  reason: "idle" | "hard_deadline";
}> {
  const now = nowIso();
  const rows = getDb()
    .prepare(
      `SELECT *,
              CASE
                WHEN hardDeadline <= ? THEN 'hard'
                WHEN ${IDLE_TIMER_ON_SQL} AND idleDeadline <= ? THEN 'idle'
                ELSE NULL
              END AS dueKind
         FROM pending_asks
         WHERE status NOT IN (${TERMINAL_ASK_STATUS_SQL})
           AND (hardDeadline <= ? OR (${IDLE_TIMER_ON_SQL} AND idleDeadline <= ?))`,
    )
    .all(...sqlParams(now, now, now, now)) as Row[];
  return rows.map((row) => ({
    ask: rowToAsk(row),
    reason: row.dueKind === "hard" ? "hard_deadline" : "idle",
  }));
}

// ---------------------------------------------------------------------------
// An outcome that settles before its wait exists
// ---------------------------------------------------------------------------
//
// An ask's outcome reaches its parent run as an event (ask.completed,
// ask.failed, ask.timeout) that the dispatcher matches against the parent's
// open waits. The parent can register that wait only after the ask call has
// returned, so a fast ask can settle first, and a dispatcher that finds no wait
// has nowhere to deliver it: the event was dropped and the parent waited until
// its own timeout (#891). Now the event is kept on the ask's row
// (`retainedEvent`) until the parent registers a wait on the ask, which takes it
// and replays it. `outcomeDeliveredAt` records that a wait received the
// outcome, so a duplicate event published later (a late agent reply after the
// sweep timed the ask out, say) is never kept for a second delivery.

/**
 * Keep a settled ask's event because no wait received it. Only the first event
 * is kept, and none once a wait has received the ask's outcome. Returns whether
 * it was kept; an event for anything but a settled ask is not.
 */
export function retainAskEvent(event: FlowEvent): boolean {
  if (!event.correlationId) {
    return false;
  }
  const result = getDb()
    .prepare(
      `UPDATE pending_asks SET retainedEvent = ?
         WHERE correlationId = ?
           AND status IN (${TERMINAL_ASK_STATUS_SQL})
           AND retainedEvent IS NULL
           AND outcomeDeliveredAt IS NULL`,
    )
    .run(...sqlParams(JSON.stringify(event), event.correlationId));
  return Number(result.changes) > 0;
}

/** A wait received this ask's outcome: nothing is kept for it now or later. */
export function markAskOutcomeDelivered(correlationId: string): void {
  getDb()
    .prepare(
      `UPDATE pending_asks SET outcomeDeliveredAt = ?, retainedEvent = NULL
         WHERE correlationId = ?
           AND status IN (${TERMINAL_ASK_STATUS_SQL})
           AND outcomeDeliveredAt IS NULL`,
    )
    .run(...sqlParams(nowIso(), correlationId));
}

/**
 * Take the kept event of an ask owned by `ownerRunId`, for replay to the wait
 * it has just registered. Taking clears it, so a second wait on the same ask
 * finds nothing. The read and the clear run back to back on the one
 * synchronous connection, and the clear only counts if it cleared something.
 */
export function takeRetainedAskEvent(correlationId: string, ownerRunId: string): FlowEvent | null {
  const db = getDb();
  const row = db
    .prepare("SELECT retainedEvent FROM pending_asks WHERE correlationId = ? AND ownerRunId = ?")
    .get(...sqlParams(correlationId, ownerRunId)) as Row | undefined;
  if (row?.retainedEvent == null) {
    return null;
  }
  const cleared = db
    .prepare("UPDATE pending_asks SET retainedEvent = NULL WHERE correlationId = ? AND retainedEvent IS NOT NULL")
    .run(...sqlParams(correlationId));
  return Number(cleared.changes) > 0 ? (JSON.parse(textFromUnknown(row.retainedEvent)) as FlowEvent) : null;
}

/**
 * Drop kept events whose parent run has ended, or is gone: no wait can take
 * them now. Run by the dispatcher's sweep, every ten seconds.
 *
 * It reads first and writes only when there is something to drop, and then
 * through the write slot. An UPDATE takes the WAL write lock even when it
 * matches no row, so the bare statement this used to be took the lock of
 * `orchestration.db` on every sweep of an idle instance, and on the
 * connection's `busy_timeout` it stopped the event loop for as long as another
 * process held that lock. The runtime-concurrency lane's no-transcript case
 * caught it whenever a sweep fell inside its three-second cross-process
 * holder: a 1.6 to 2.2 s block at 1% CPU, which a CPU profile put on this
 * statement (2026-10-16). A reader takes no write lock in WAL mode, so the
 * check costs a contended instance nothing.
 */
export async function clearRetainedAskEventsOfEndedRuns(): Promise<number> {
  const live = NON_TERMINAL_RUN_STATUSES.map((status) => `'${status}'`).join(",");
  const ofEndedRuns = `retainedEvent IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM flow_runs WHERE flow_runs.id = pending_asks.ownerRunId AND flow_runs.status IN (${live})
           )`;
  if (!getDb().prepare(`SELECT 1 FROM pending_asks WHERE ${ofEndedRuns} LIMIT 1`).get()) {
    return 0;
  }
  // One statement, so it takes the lock as its first act and is safe to retry.
  const result = await runOrchestrationWrite(() =>
    getDb().prepare(`UPDATE pending_asks SET retainedEvent = NULL WHERE ${ofEndedRuns}`).run(),
  );
  return Number(result.changes);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A settled ask: nothing moves it again, and no event for it should follow. */
export function isTerminalAskStatus(status: PendingAskStatus): boolean {
  return TERMINAL_ASK_STATUSES.includes(status);
}

function nowIso(): string {
  return new Date().toISOString();
}

function isoFromOffset(addMs: number): string {
  return new Date(Date.now() + addMs).toISOString();
}

function isoFromIso(iso: string, addMs: number): string {
  return new Date(new Date(iso).getTime() + addMs).toISOString();
}

function ulid(): string {
  // 26-char-ish stable id; randomUUID without dashes is fine for our scale.
  return randomUUID().replace(/-/g, "");
}
