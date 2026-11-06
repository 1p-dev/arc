import {
  dropFoldedA2aShareTables,
  presentFoldedA2aTables,
  SHARE_KINDS_FOLD_MIGRATION_ID,
} from "../a2a/open/fold-drop.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * Public links and chat invites become kinds of share (private-repo/1p/plans/shared-documents/
 * D13, lanes/fold.md F8): the three tables they lived in are dropped and the
 * `@open` grants their rows name are revoked with their live conversations.
 * Nothing is copied forward (operator ruling 2 and group 6).
 *
 * The runner's marker is the fold's one-line done marker (finding 16): after a
 * rollback, whose older image recreates the tables empty, the runner finds the
 * marker standing and `undone` answering yes, and drops them again under the
 * same rule, never revoking a grant an agent share made after the fold holds.
 * The schema file never touches them: `player-one-db` imports nothing from
 * `a2a` (instance-transfer/graph.test.ts keeps the transfer bundle free of it).
 * A fresh database never had the tables, so `verify` holds and the runner marks
 * it without running.
 */
export const migration: PlayerOneMigration = {
  id: SHARE_KINDS_FOLD_MIGRATION_ID,
  introducedIn: "4.0.14",
  kind: "schema",
  run: ({ db, log }) => {
    const dropped = dropFoldedA2aShareTables(db, Date.now());
    log.info(
      `share kinds fold: dropped ${dropped.droppedTables.length} table(s), revoked ${dropped.revokedGrants} public link grant(s) and ended ${dropped.endedConversations} conversation(s)`,
    );
  },
  verify: ({ db }) => presentFoldedA2aTables(db).length === 0,
  undone: ({ db }) => presentFoldedA2aTables(db).length > 0,
};
