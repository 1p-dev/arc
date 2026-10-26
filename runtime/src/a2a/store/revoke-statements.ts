/**
 * The two statements a revocation is made of, on a connection the caller holds.
 *
 * A LEAF, so a writer that already holds a transaction can run them without
 * going back through the write slot: the grant and context stores run them on
 * the slot (`revokeA2aGrant`, `markA2aContextsRevoked`), and the fold of public
 * links and chat invites into the share store runs them inside the migration
 * runner's `BEGIN IMMEDIATE` (`a2a/open/fold-drop.ts`), where a second slot
 * write would wait on itself. One home for each statement, so a revocation
 * means the same thing whichever door it came through.
 */

import type { DatabaseSync } from "node:sqlite";

/**
 * A late send's marks, emptied. Spliced into every statement that ends a
 * conversation, so an ended one carries none of them from that moment and the
 * maintenance pass only ever meets the ones that went quiet.
 */
export const LATE_SEND_MARKS_CLEARED =
  "carried_up_to = NULL, received_reply_ids = NULL, pull_owed_at = NULL, late_mark_at = NULL";

/** Revoke one grant row. Terminal and idempotent: a revoked grant keeps its first time. */
export function revokeA2aGrantRow(database: DatabaseSync, grantId: string, at: number): void {
  database
    .prepare(
      "UPDATE a2a_grants SET state = 'revoked', revoked_at = ?, updated_at = ? WHERE grant_id = ? AND state <> 'revoked'",
    )
    .run(at, at, grantId);
}

/**
 * End every live conversation on a grant. A deleted conversation stays
 * deleted: the update names `state = 'active'`. Answers how many it ended.
 */
export function markA2aContextsRevokedRows(database: DatabaseSync, grantId: string, at: number): number {
  const result = database
    .prepare(
      `UPDATE a2a_contexts SET state = 'revoked', updated_at = ?, ${LATE_SEND_MARKS_CLEARED}
        WHERE grant_id = ? AND state = 'active'`,
    )
    .run(at, grantId);
  return Number(result.changes ?? 0);
}
