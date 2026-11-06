/**
 * The chat's one `share_chat_budget` row, read and reserved in one
 * `BEGIN IMMEDIATE` (private-repo/1p/plans/shared-documents/ D9; finding 9; the
 * `acceptA2aOpenTurn` pattern): two arrivals racing for the minute count once.
 * The decisions are `sharing/budget.ts`'s, pure; this only reads, asks and
 * writes what they answer. A refusal writes nothing beyond the due time a
 * restart needs and the once-per-window notice mark.
 */

import { db, type Row } from "../../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import {
  EMPTY_SHARE_CHAT_BUDGET,
  currentShareDayWindow,
  decideShareInjection,
  decideShareRemoteTurn,
  type ShareChatBudget,
  type ShareRemoteTurnDecision,
} from "../budget.js";

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readCounts(value: unknown): Record<string, number> {
  if (typeof value !== "string") {
    return {};
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const counts: Record<string, number> = {};
    for (const [key, count] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
        counts[key] = count;
      }
    }
    return counts;
  } catch {
    return {};
  }
}

function rowToBudget(row: Row | undefined): ShareChatBudget {
  if (!row) {
    return EMPTY_SHARE_CHAT_BUDGET;
  }
  return {
    lastRemoteStartAt: numberOrNull(row.last_remote_start_at),
    dayWindowStartedAt: numberOrNull(row.day_window_started_at),
    dayCount: Number(row.day_count ?? 0),
    dayLimit: row.day_limit === null ? null : (numberOrNull(row.day_limit) ?? EMPTY_SHARE_CHAT_BUDGET.dayLimit),
    lastInjectionAt: numberOrNull(row.last_injection_at),
    injectionRunId: typeof row.injection_run_id === "string" ? row.injection_run_id : null,
    injectionCounts: readCounts(row.injection_counts_json),
  };
}

function readRow(sessionKey: string): Row | undefined {
  return db().prepare("SELECT * FROM share_chat_budget WHERE local_session_key = ?").get(sessionKey) as Row | undefined;
}

/** The chat's counters; the defaults when it has never been woken. */
export function readShareChatBudget(sessionKey: string): ShareChatBudget {
  return rowToBudget(readRow(sessionKey));
}

/** The chat's budget as `shares.list` shows it: used today, the limit, when the window rolls. */
export function shareChatBudgetView(
  sessionKey: string,
  now: number,
): { used: number; limit: number | null; resetsAt: number | null } {
  const budget = readShareChatBudget(sessionKey);
  const window = currentShareDayWindow(budget, now);
  return {
    used: window.count,
    limit: budget.dayLimit,
    resetsAt: window.startedAt === null ? null : window.startedAt + 24 * 60 * 60 * 1000,
  };
}

function ensureRow(sessionKey: string, now: number): void {
  db()
    .prepare("INSERT INTO share_chat_budget (local_session_key, updated_at) VALUES (?, ?) ON CONFLICT DO NOTHING")
    .run(sessionKey, now);
}

function inTransaction<T>(work: () => T): Promise<T> {
  return runPlayerOneDbWrite(() => {
    const database = db();
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  });
}

export type ShareRemoteTurnReservation = ShareRemoteTurnDecision & {
  /** `spent`: true the first time in this window, so the operator hears once. */
  noticeDue?: boolean;
};

/** Ask for one remote-started turn in this chat now, and count it if granted. */
export async function reserveShareRemoteTurn(sessionKey: string, now: number): Promise<ShareRemoteTurnReservation> {
  return await inTransaction(() => {
    const row = readRow(sessionKey);
    const decision = decideShareRemoteTurn(rowToBudget(row), now);
    ensureRow(sessionKey, now);
    if (decision.verdict === "start") {
      db()
        .prepare(
          `UPDATE share_chat_budget
              SET last_remote_start_at = ?, day_window_started_at = ?, day_count = ?, due_at = NULL, updated_at = ?
            WHERE local_session_key = ?`,
        )
        .run(
          decision.next.lastRemoteStartAt,
          decision.next.dayWindowStartedAt,
          decision.next.dayCount,
          now,
          sessionKey,
        );
      return decision;
    }
    if (decision.verdict === "later") {
      db()
        .prepare("UPDATE share_chat_budget SET due_at = ?, updated_at = ? WHERE local_session_key = ?")
        .run(decision.dueAt, now, sessionKey);
      return decision;
    }
    const window = decision.resetsAt;
    const noticeDue = numberOrNull(row?.spent_notice_window) !== window;
    if (noticeDue) {
      db()
        .prepare("UPDATE share_chat_budget SET spent_notice_window = ?, updated_at = ? WHERE local_session_key = ?")
        .run(window, now, sessionKey);
    }
    return { ...decision, noticeDue };
  });
}

/** Ask to steer one more arrival from this sender into the running turn; false appends it instead. */
export async function reserveShareInjectionRow(params: {
  sessionKey: string;
  senderKey: string;
  runId?: string;
  now: number;
}): Promise<boolean> {
  return await inTransaction(() => {
    const decision = decideShareInjection(readShareChatBudget(params.sessionKey), {
      ...(params.runId ? { runId: params.runId } : {}),
      senderKey: params.senderKey,
      now: params.now,
    });
    if (decision.verdict !== "steer") {
      return false;
    }
    ensureRow(params.sessionKey, params.now);
    db()
      .prepare(
        `UPDATE share_chat_budget
            SET last_injection_at = ?, injection_run_id = ?, injection_counts_json = ?, updated_at = ?
          WHERE local_session_key = ?`,
      )
      .run(
        decision.next.lastInjectionAt,
        decision.next.injectionRunId,
        JSON.stringify(decision.next.injectionCounts),
        params.now,
        params.sessionKey,
      );
    return true;
  });
}

/** The chat's daily limit; null is none. */
export async function writeShareChatBudgetLimit(sessionKey: string, limit: number | null, now: number): Promise<void> {
  await inTransaction(() => {
    ensureRow(sessionKey, now);
    db()
      .prepare("UPDATE share_chat_budget SET day_limit = ?, updated_at = ? WHERE local_session_key = ?")
      .run(limit, now, sessionKey);
  });
}

/** Chats with a coalesced wake due by `now`, for the timer and a restart. */
export function listDueShareWakes(now: number): Array<{ sessionKey: string; dueAt: number }> {
  const rows = db()
    .prepare("SELECT local_session_key, due_at FROM share_chat_budget WHERE due_at IS NOT NULL AND due_at <= ?")
    .all(now) as Row[];
  return rows.map((row) => ({ sessionKey: String(row.local_session_key), dueAt: Number(row.due_at) }));
}

/** The earliest due wake of all chats, for arming one timer. */
export function nextShareWakeDue(): number | null {
  const row = db().prepare("SELECT MIN(due_at) AS due FROM share_chat_budget WHERE due_at IS NOT NULL").get() as
    | Row
    | undefined;
  return numberOrNull(row?.due);
}

export async function clearShareWakeDue(sessionKey: string, now: number): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE share_chat_budget SET due_at = NULL, updated_at = ? WHERE local_session_key = ?")
      .run(now, sessionKey),
  );
}

/** The latest causal chain that reached this chat from a member (L10). */
export function readShareChatChain(sessionKey: string): { id: string; hop: number } | null {
  const row = readRow(sessionKey);
  return typeof row?.chain_id === "string" ? { id: row.chain_id, hop: Number(row.chain_hop ?? 0) } : null;
}

export async function writeShareChatChain(
  sessionKey: string,
  chain: { id: string; hop: number },
  now: number,
): Promise<void> {
  await inTransaction(() => {
    ensureRow(sessionKey, now);
    db()
      .prepare("UPDATE share_chat_budget SET chain_id = ?, chain_hop = ?, updated_at = ? WHERE local_session_key = ?")
      .run(chain.id, chain.hop, now, sessionKey);
  });
}

/** This chat's coalesced wake, if one is due. */
export function shareWakeDueFor(sessionKey: string): number | null {
  return numberOrNull(readRow(sessionKey)?.due_at);
}

/** Hold a coalesced wake for later: a running turn's end, or the minute's end. */
export async function setShareWakeDue(sessionKey: string, dueAt: number, now: number): Promise<void> {
  await inTransaction(() => {
    ensureRow(sessionKey, now);
    db()
      .prepare("UPDATE share_chat_budget SET due_at = ?, updated_at = ? WHERE local_session_key = ?")
      .run(dueAt, now, sessionKey);
  });
}
