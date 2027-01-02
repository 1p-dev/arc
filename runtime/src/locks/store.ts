/**
 * The `locks` table of 1p.db: every read and write of it
 * (`store.one-owner.test.ts` holds the tree to that).
 *
 * The schema is in `player-one-db/locks-schema.ts`. This module trusts its
 * input: text is checked where it comes in (`validate.ts`), and the rules run
 * inside the write lock through `changeResource`, so two changes at once
 * cannot each pass a check the other breaks. Every write goes through the
 * 1p.db write slot (`runPlayerOneDbWrite`), one transaction each, taking the
 * lock first.
 */

import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import {
  GRANT_NOT_DELIVERED,
  GRANT_NOT_DELIVERED_TOLD,
  type LockEndReason,
  type LockKind,
  type LockNotice,
  type LockRow,
  type LockState,
  type LockWakeMode,
} from "./types.js";

export const LOCKS_TABLE = "locks";

/** Ended rows are the record of what happened for this long, then pruned. */
export const LOCK_ENDED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type Row = {
  id: string;
  resource: string;
  kind: LockKind;
  seats: number | null;
  state: LockState;
  session_key: string;
  agent_id: string;
  arc_team: string | null;
  task: string | null;
  reason: string;
  wake_mode: LockWakeMode;
  ttl_ms: number;
  expires_at: number;
  granted_at: number | null;
  ended_at: number | null;
  end_reason: LockEndReason | null;
  end_note: string | null;
  notice: LockNotice | null;
  start_by: number | null;
  wait_until: number | null;
  passed_over: number | null;
  passed_over_at: number | null;
  created_at: number;
  updated_at: number;
};

const COLUMNS = [
  "id",
  "resource",
  "kind",
  "seats",
  "state",
  "session_key",
  "agent_id",
  "arc_team",
  "task",
  "reason",
  "wake_mode",
  "ttl_ms",
  "expires_at",
  "granted_at",
  "ended_at",
  "end_reason",
  "end_note",
  "notice",
  "start_by",
  "wait_until",
  "passed_over",
  "passed_over_at",
  "created_at",
  "updated_at",
] as const;

/** Queue order: who came first, and the insert order for a tie. */
const QUEUE_ORDER = "ORDER BY created_at, rowid";

function fromRow(row: Row): LockRow {
  return {
    id: row.id,
    resource: row.resource,
    kind: row.kind,
    ...(row.seats === null ? {} : { seats: Number(row.seats) }),
    state: row.state,
    sessionKey: row.session_key,
    agentId: row.agent_id,
    ...(row.arc_team === null ? {} : { arcTeam: row.arc_team }),
    ...(row.task === null ? {} : { task: row.task }),
    reason: row.reason,
    wakeMode: row.wake_mode,
    ttlMs: Number(row.ttl_ms),
    expiresAt: Number(row.expires_at),
    ...(row.granted_at === null ? {} : { grantedAt: Number(row.granted_at) }),
    ...(row.ended_at === null ? {} : { endedAt: Number(row.ended_at) }),
    ...(row.end_reason === null ? {} : { endReason: row.end_reason }),
    ...(row.end_note === null ? {} : { endNote: row.end_note }),
    ...(row.notice === null ? {} : { notice: row.notice }),
    ...(row.start_by === null ? {} : { startBy: Number(row.start_by) }),
    ...(row.wait_until === null ? {} : { waitUntil: Number(row.wait_until) }),
    ...(row.passed_over === null ? {} : { passedOver: Number(row.passed_over) }),
    ...(row.passed_over_at === null ? {} : { passedOverAt: Number(row.passed_over_at) }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function values(row: LockRow): Array<string | number | null> {
  return [
    row.id,
    row.resource,
    row.kind,
    row.seats ?? null,
    row.state,
    row.sessionKey,
    row.agentId,
    row.arcTeam ?? null,
    row.task ?? null,
    row.reason,
    row.wakeMode,
    row.ttlMs,
    row.expiresAt,
    row.grantedAt ?? null,
    row.endedAt ?? null,
    row.endReason ?? null,
    row.endNote ?? null,
    row.notice ?? null,
    row.startBy ?? null,
    row.waitUntil ?? null,
    row.passedOver ?? null,
    row.passedOverAt ?? null,
    row.createdAt,
    row.updatedAt,
  ];
}

function activeRows(db: DatabaseSync, resource: string): LockRow[] {
  const rows = db
    .prepare(`SELECT * FROM ${LOCKS_TABLE} WHERE resource = ? AND state IN ('held', 'waiting') ${QUEUE_ORDER}`)
    .all(resource) as Row[];
  return rows.map(fromRow);
}

/** What a change writes: rows to add and rows to replace, whole. */
export type LockWrite = { insert?: readonly LockRow[]; update?: readonly LockRow[] };

/**
 * Change one resource. `decide` sees its held and waiting rows in queue order
 * inside the write lock and answers what to write and what to return; it must
 * be pure, since a busy lock runs it again.
 */
export async function changeResource<R>(
  resource: string,
  decide: (rows: LockRow[]) => { write: LockWrite; result: R },
): Promise<R> {
  const db = getPlayerOneDb();
  return await runPlayerOneDbWrite(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const { write, result } = decide(activeRows(db, resource));
      // Updates first: a row ending here frees its (resource, session) slot for a row inserted here.
      const update = db.prepare(
        `UPDATE ${LOCKS_TABLE} SET ${COLUMNS.slice(1)
          .map((column) => `${column} = ?`)
          .join(", ")} WHERE id = ?`,
      );
      for (const row of write.update ?? []) {
        const [id, ...rest] = values(row);
        update.run(...rest, id);
      }
      const insert = db.prepare(
        `INSERT INTO ${LOCKS_TABLE} (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
      );
      for (const row of write.insert ?? []) {
        insert.run(...values(row));
      }
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/** Held and waiting rows, of one resource or of all, in queue order. */
export function listActiveLockRows(resource?: string): LockRow[] {
  const db = getPlayerOneDb();
  if (resource !== undefined) {
    return activeRows(db, resource);
  }
  const rows = db
    .prepare(`SELECT * FROM ${LOCKS_TABLE} WHERE state IN ('held', 'waiting') ORDER BY resource, created_at, rowid`)
    .all() as Row[];
  return rows.map(fromRow);
}

/** One claim by its id, whatever its state, or undefined when the table has none. */
export function readLockRow(id: string): LockRow | undefined {
  const row = getPlayerOneDb().prepare(`SELECT * FROM ${LOCKS_TABLE} WHERE id = ?`).get(id) as Row | undefined;
  return row ? fromRow(row) : undefined;
}

/**
 * The session's claims that ended because it could not be told of the grant, and that it has not been told of since,
 * oldest first. A lock it holds or waits for again is left out: what it did since is the newer word.
 */
export function listUntoldPassedOnGrants(sessionKey: string): LockRow[] {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT * FROM ${LOCKS_TABLE} AS ended WHERE session_key = ? AND end_reason = 'released' AND end_note = ?
         AND NOT EXISTS (
           SELECT 1 FROM ${LOCKS_TABLE} AS live
           WHERE live.resource = ended.resource AND live.session_key = ended.session_key
             AND live.state IN ('held', 'waiting')
         )
       ORDER BY ended_at, rowid`,
    )
    .all(sessionKey, GRANT_NOT_DELIVERED) as Row[];
  return rows.map(fromRow);
}

/** The session has been told that these locks were passed on. */
export async function markPassedOnGrantsTold(ids: readonly string[]): Promise<void> {
  const db = getPlayerOneDb();
  await runPlayerOneDbWrite(() => {
    const mark = db.prepare(`UPDATE ${LOCKS_TABLE} SET end_note = ? WHERE id = ? AND end_note = ?`);
    for (const id of ids) {
      mark.run(GRANT_NOT_DELIVERED_TOLD, id, GRANT_NOT_DELIVERED);
    }
  });
}

/** Whether `id` is still a held claim in the table: unexpired, or granted and waiting for its session's turn to start. */
export function isLockClaimHeld(id: string, now: number): boolean {
  const row = getPlayerOneDb()
    .prepare(
      `SELECT 1 FROM ${LOCKS_TABLE} WHERE id = ? AND state = 'held' AND (expires_at > ? OR start_by IS NOT NULL)`,
    )
    .get(id, now);
  return row !== undefined;
}

/** The most recent ended rows of one resource, newest first. */
export function listEndedLockRows(resource: string, limit: number): LockRow[] {
  const rows = getPlayerOneDb()
    .prepare(`SELECT * FROM ${LOCKS_TABLE} WHERE resource = ? AND state = 'ended' ORDER BY ended_at DESC LIMIT ?`)
    .all(resource, limit) as Row[];
  return rows.map(fromRow);
}

/** Every row that owes its session a wake, oldest change first. */
export function listOwedLockNotices(): LockRow[] {
  const rows = getPlayerOneDb()
    .prepare(`SELECT * FROM ${LOCKS_TABLE} WHERE notice IS NOT NULL ORDER BY updated_at, rowid`)
    .all() as Row[];
  return rows.map(fromRow);
}

/** The wake was accepted: clear it, unless the row has since moved on to another. */
export async function clearLockNotice(id: string, notice: LockNotice): Promise<void> {
  const db = getPlayerOneDb();
  await runPlayerOneDbWrite(() =>
    db.prepare(`UPDATE ${LOCKS_TABLE} SET notice = NULL WHERE id = ? AND notice = ?`).run(id, notice),
  );
}

/** The earliest time-out still to come, or undefined when nothing is held or queued. */
export function nextLockDeadline(): number | undefined {
  const row = getPlayerOneDb()
    .prepare(`SELECT MIN(expires_at) AS at FROM ${LOCKS_TABLE} WHERE state IN ('held', 'waiting')`)
    .get() as { at: number | null } | undefined;
  return row?.at === null || row?.at === undefined ? undefined : Number(row.at);
}

/** Resources with a claim or a wait that has timed out by `now`. */
export function listDueLockResources(now: number): string[] {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT DISTINCT resource FROM ${LOCKS_TABLE} WHERE state IN ('held', 'waiting') AND expires_at <= ? ORDER BY resource`,
    )
    .all(now) as Array<{ resource: string }>;
  return rows.map((row) => row.resource);
}

/** The session's granted claims whose time has not begun: its turn has not started yet. Matched without case. */
export function listUnstartedGrants(sessionKey: string): LockRow[] {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT * FROM ${LOCKS_TABLE} WHERE state = 'held' AND start_by IS NOT NULL AND lower(session_key) = lower(?)`,
    )
    .all(sessionKey) as Row[];
  return rows.map(fromRow);
}

/** Forget ended rows older than the retention that owe nothing. */
export async function pruneEndedLockRows(now: number): Promise<number> {
  const db = getPlayerOneDb();
  return runPlayerOneDbWrite(() =>
    Number(
      db
        .prepare(`DELETE FROM ${LOCKS_TABLE} WHERE state = 'ended' AND notice IS NULL AND ended_at < ?`)
        .run(now - LOCK_ENDED_RETENTION_MS).changes,
    ),
  );
}
