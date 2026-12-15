/**
 * One-time cleanup: clear stale unread flags on non-operator and worker
 * sessions (T-1214).
 *
 * Before T-1214, every assistant message on helper, ACP harness, subagent,
 * A2A, scheduled, flow, and API sessions incremented `unreadAgentCount`,
 * inflating both the phone push badge (`aps.badge`) and Sidekick's unread
 * count. Now those sessions never become unread, and the phone badge counts
 * only the operator's own chats (`session_operator_last`).
 *
 * This boot-once migration zeroes `unread` and `unreadAgentCount` on every
 * `session_index` row that either fails the shared unread-eligibility rule or
 * has no row in `session_operator_last`. It defers until
 * `sidebar_operator_backfill_v1` is recorded in `player_one_meta` so a tenant
 * upgrading from before #1287 never clears the operator's own unread chats
 * before `session_operator_last` is populated.
 *
 * Idempotent: running twice changes nothing the second time.
 */
import type { DatabaseSync } from "node:sqlite";
import { unreadEligibleSessionSql } from "../sessions/unread-eligibility.js";
import { OPERATOR_BACKFILL_DONE_META_KEY } from "../sidebar/operator-participation-backfill.js";
import type { PlayerOneMigration } from "./types.js";

export const CLEAR_NON_OPERATOR_UNREAD_ID = "2026-12-14-clear-non-operator-unread";

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function hasBackfillDoneMarker(db: DatabaseSync): boolean {
  if (!tableExists(db, "player_one_meta")) {
    return false;
  }
  const row = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY) as
    | { value?: unknown }
    | undefined;
  return typeof row?.value === "string" && row.value.trim().length > 0;
}

function clearableWhereSql(): string {
  return `(session_index.unread = 1 OR session_index.unreadAgentCount > 0)
    AND (
      NOT (${unreadEligibleSessionSql("session_index")})
      OR NOT EXISTS (
        SELECT 1
          FROM session_operator_last p
         WHERE p.session_key = session_index.sessionKey
      )
    )`;
}

function countClearableRows(db: DatabaseSync): number {
  if (!tableExists(db, "session_index")) {
    return 0;
  }
  if (!tableExists(db, "session_operator_last")) {
    const row = db
      .prepare("SELECT COUNT(*) AS cnt FROM session_index WHERE unread = 1 OR unreadAgentCount > 0")
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM session_index WHERE ${clearableWhereSql()}`).get() as
    | { cnt?: number }
    | undefined;
  return Number(row?.cnt ?? 0);
}

export function createClearNonOperatorUnreadMigration(): PlayerOneMigration {
  return {
    id: CLEAR_NON_OPERATOR_UNREAD_ID,
    introducedIn: "4.0.69",
    kind: "boot-once",
    deferral: ({ db }) => {
      if (!tableExists(db, "session_operator_last")) {
        return "waits for session_operator_last table before clearing non-operator unread counts";
      }
      if (!hasBackfillDoneMarker(db)) {
        return `waits for ${OPERATOR_BACKFILL_DONE_META_KEY} so operator chats are populated in session_operator_last before clearing non-operator unread counts`;
      }
      return undefined;
    },
    run: ({ db, log }) => {
      if (!tableExists(db, "session_index") || !tableExists(db, "session_operator_last")) {
        return;
      }
      const result = db
        .prepare(`UPDATE session_index SET unread = 0, unreadAgentCount = 0 WHERE ${clearableWhereSql()}`)
        .run();
      const cleared = Number(result.changes ?? 0);
      if (cleared > 0) {
        log.info(`clear non-operator unread: cleared ${cleared} session(s)`);
      }
    },
    verify: ({ db }) => countClearableRows(db) === 0,
  };
}

export const migration: PlayerOneMigration = createClearNonOperatorUnreadMigration();
