import type { DatabaseSync } from "node:sqlite";

/**
 * Seat keys in 1p.db (schema version 64; private-repo/1p/plans/machines/
 * PLAN.md, "Inference, usage and the seat's key"). Called once from
 * `migratePlayerOneDb`, the one migration owner, after `ensureMachinesSchema`. A
 * new table and two indexes only, so a fresh database and a migrated one take
 * the same path and no existing row is touched. `seat-keys/store.ts` is the
 * only module that reads or writes it.
 *
 * A row is one API key an agent had made for a seat it holds: the key itself
 * is an ordinary `api_keys` row (`key_id`), scoped `completions`, and this row
 * says what it is for, so the auth path can refuse it once its seat is gone
 * and the call log (whose `subject_id` is the key id) can be read by session,
 * agent, team and task. `claim_id` is the lock claim (`locks.id`) the key was
 * made for, `resource` its `machine:<name>`, and `session_key`, `agent_id`,
 * `arc_team` and `task` are copied from that claim when the key was made.
 * `vault_item_id` is the vault item holding the secret, owned by the agent in
 * `project_id`.
 *
 * `ended_at` and `end_reason` are set once the key stops working for good (its
 * seat ended, its holder was halted, the operator's switch went off, the
 * operator revoked it, it lapsed); `vault_removed_at` once its vault item was
 * removed, so a removal a restart cut off is done by the next boot. Rows are
 * kept after they end: they are what attributes the call log's rows.
 *
 * The end reasons are not a CHECK, so a later image can add one without a
 * table rebuild; `seat-keys/store.ts` reads an unknown one as an ended key.
 *
 * `harness` (schema version 69) is the coding harness a key on a machine was
 * made for, when its maker named one (`claude`, `codex`, ...): the endpoint
 * then serves the key from that harness's own account list, as it serves a
 * harness session's (`gateway/harness-pool/caller.ts`). Null for a key made
 * without one, and for a harness session's own key, whose `resource`
 * (`harness:<name>`) names its harness. Added as a nullable column, so no row
 * changes.
 */
export function ensureSeatKeysSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS seat_keys (
      key_id            TEXT PRIMARY KEY,
      claim_id          TEXT NOT NULL CHECK (length(claim_id) > 0),
      resource          TEXT NOT NULL CHECK (length(resource) > 0),
      session_key       TEXT NOT NULL CHECK (length(session_key) > 0),
      agent_id          TEXT NOT NULL CHECK (length(agent_id) > 0),
      arc_team          TEXT,
      task              TEXT,
      project_id        TEXT NOT NULL,
      vault_item_id     TEXT NOT NULL,
      created_at        INTEGER NOT NULL,
      expires_at        INTEGER NOT NULL,
      ended_at          INTEGER,
      end_reason        TEXT,
      vault_removed_at  INTEGER,
      CHECK ((ended_at IS NULL) = (end_reason IS NULL))
    )
  `);
  const columns = db.prepare("PRAGMA table_info(seat_keys)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "harness")) {
    db.exec("ALTER TABLE seat_keys ADD COLUMN harness TEXT");
  }
  // One live key for each claim: a second request for the same seat is given the first.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_seat_keys_live_claim ON seat_keys(claim_id) WHERE ended_at IS NULL");
  // How many a session made lately, and its live keys when it is halted.
  db.exec("CREATE INDEX IF NOT EXISTS idx_seat_keys_session ON seat_keys(session_key, created_at)");
}
