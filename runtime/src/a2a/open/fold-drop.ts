/**
 * The fold's one-time drop of the three tables public links and chat invites
 * lived in before they became shares (planning/shared-documents D13, lanes/fold.md
 * F8, security review finding 16).
 *
 * NOTHING IS COPIED FORWARD (operator ruling 2 and group 6; the 1p.db backup the deploy takes is the rollback). The rows go,
 * and so does the access they stood for: every `@open` grant a dropped open
 * publication names is revoked with its live conversations, so a visitor holding
 * an old address is refused and the next open of that agent mints a fresh grant
 * rather than reusing the old one (today's open reuses a live grant it finds).
 * A chat invite grants nothing, so dropping one revokes nothing.
 *
 * ONLY WHAT THE DROPPED ROWS NAME. After the fold an agent share holds its own
 * grant in `share_agent_links.grant_id`; a rollback boots the old image, whose
 * ensure calls recreate the three tables empty, and the roll-forward drops them
 * again. A grant a `share_agent_links` row holds is never revoked here, and an
 * `@open` grant no dropped row names is left alone, so the links made after the
 * fold keep working through any number of rollbacks (finding 16).
 *
 * A LEAF on purpose: `player-one-db/schema.ts` (the rollback check) and the
 * migration both import it, and it imports only the reserved grantee literal,
 * the revoke statements and the marker key. It opens no transaction of its own
 * except in the rollback check, which runs outside any.
 */

import type { DatabaseSync } from "node:sqlite";
import { playerOneMigrationMarkerKey } from "../../migrations/marker-key.js";
import { markA2aContextsRevokedRows, revokeA2aGrantRow } from "../store/revoke-statements.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

/** The migration that drops them, by id: the runner's marker is its done marker. */
export const SHARE_KINDS_FOLD_MIGRATION_ID = "2026-10-26-share-kinds-fold";

/** The three tables the fold retires, children before their parents. */
export const FOLDED_A2A_TABLES = ["a2a_open_conversations", "a2a_open_publications", "a2a_chat_invites"] as const;

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** Which of the retired tables this database still holds. */
export function presentFoldedA2aTables(db: DatabaseSync): string[] {
  return FOLDED_A2A_TABLES.filter((table) => tableExists(db, table));
}

/**
 * The live `@open` grants a row of the old open table names and no agent share
 * holds. A grant is named by at most one open row, but DISTINCT costs nothing.
 */
function grantsOnlyTheDroppedRowsName(db: DatabaseSync): string[] {
  if (!tableExists(db, "a2a_open_publications")) {
    return [];
  }
  const heldByAShare = tableExists(db, "share_agent_links")
    ? "AND NOT EXISTS (SELECT 1 FROM share_agent_links l WHERE l.grant_id = p.grant_id)"
    : "";
  const rows = db
    .prepare(
      `SELECT DISTINCT p.grant_id AS grant_id
         FROM a2a_open_publications p
         JOIN a2a_grants g ON g.grant_id = p.grant_id
        WHERE p.grant_id IS NOT NULL AND g.grantee_peer_id = ? AND g.state <> 'revoked'
          ${heldByAShare}`,
    )
    .all(A2A_OPEN_GRANTEE_PEER_ID) as Array<{ grant_id: unknown }>;
  return rows.map((row) => String(row.grant_id));
}

export type FoldedA2aDrop = { droppedTables: string[]; revokedGrants: number; endedConversations: number };

/**
 * Revoke what the old rows name, then drop the tables. Runs on the caller's
 * connection inside the caller's transaction (the migration runner's, or the
 * rollback check's below); every statement is safe to run again.
 */
export function dropFoldedA2aShareTables(db: DatabaseSync, now: number): FoldedA2aDrop {
  const grants = grantsOnlyTheDroppedRowsName(db);
  let endedConversations = 0;
  for (const grantId of grants) {
    revokeA2aGrantRow(db, grantId, now);
    endedConversations += markA2aContextsRevokedRows(db, grantId, now);
  }
  const droppedTables = presentFoldedA2aTables(db);
  for (const table of droppedTables) {
    db.exec(`DROP TABLE IF EXISTS ${table}`);
  }
  return { droppedTables, revokedGrants: grants.length, endedConversations };
}

/**
 * The rollback check `migratePlayerOneDb` runs on every boot: when the fold has
 * run here (its marker stands) and an older image has since recreated any of
 * the retired tables, drop them again under the same rule, in one
 * `BEGIN IMMEDIATE`. Before the fold has run the runner does the first drop, so
 * this does nothing; on a fresh database there is nothing to find.
 */
export function dropReappearedFoldedA2aTables(db: DatabaseSync, now: number = Date.now()): FoldedA2aDrop | null {
  if (presentFoldedA2aTables(db).length === 0 || !tableExists(db, "player_one_meta")) {
    return null;
  }
  const marked = db
    .prepare("SELECT 1 FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(SHARE_KINDS_FOLD_MIGRATION_ID));
  if (marked === undefined) {
    return null;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const dropped = dropFoldedA2aShareTables(db, now);
    db.exec("COMMIT");
    return dropped;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
