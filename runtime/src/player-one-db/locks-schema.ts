import type { DatabaseSync } from "node:sqlite";

/**
 * Locks in 1p.db (schema version 62; private-repo/1p/plans/arc/sections/
 * 06-approvals-secrets-and-locks.md, "Locks"). Called once from
 * `migratePlayerOneDb`, the one migration owner, after `ensureTeamsSchema`. A
 * new table and two indexes only, so a fresh database and a migrated one take
 * the same path and no existing row is touched. `locks/store.ts` is the only
 * module that reads or writes it.
 *
 * One pool per installation. A row is one session's claim on one resource:
 * `held` while it has it, `waiting` while it is queued for it, and `ended`
 * once it was released, timed out, broken by the operator or left the queue.
 * Ended rows are kept for a week as the record of what happened, a break's
 * reason among them, and then pruned.
 *
 * `kind` is `exclusive` (one holder) or `shared` (a seat: up to `seats`
 * holders at once, any number when `seats` is null). `expires_at` is when a
 * held claim times out, or when a waiter stops waiting. `ttl_ms` is how long
 * a waiter holds the lock once it is granted. `wake_mode` is how the session
 * is told about its claim: `interrupt` joins a running turn, `wake` takes the
 * next turn.
 *
 * `start_by` is set while a claim granted from the queue waits for its session's
 * turn to start: its `ttl_ms` has not begun, and past that time the lock may go
 * to the next in line; `wait_until` keeps when the session stops waiting, for its
 * place in the queue then. `passed_over` counts how often it did, `passed_over_at`
 * is the last time.
 *
 * `notice` is a wake the store owes the session (`granted`, `expired`,
 * `broken`, `wait-expired`): written in the same transaction as the change it
 * reports and cleared once the session-input queue has accepted it, so a wake
 * a restart cut off is sent by the next boot. Nothing else ever fills it.
 *
 * The CHECKs are the invariants no later image will relax. The length limits
 * are not CHECKs on purpose: they are checked once at the boundary
 * (`locks/validate.ts`).
 */
export function ensureLocksSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS locks (
      id           TEXT PRIMARY KEY,
      resource     TEXT NOT NULL CHECK (length(resource) > 0),
      kind         TEXT NOT NULL CHECK (kind IN ('exclusive', 'shared')),
      seats        INTEGER CHECK (seats IS NULL OR (seats > 0 AND kind = 'shared')),
      state        TEXT NOT NULL CHECK (state IN ('held', 'waiting', 'ended')),
      session_key  TEXT NOT NULL,
      agent_id     TEXT NOT NULL,
      arc_team     TEXT,
      task         TEXT,
      reason       TEXT NOT NULL,
      wake_mode    TEXT NOT NULL CHECK (wake_mode IN ('interrupt', 'wake')),
      ttl_ms       INTEGER NOT NULL CHECK (ttl_ms > 0),
      expires_at   INTEGER NOT NULL,
      granted_at   INTEGER,
      ended_at     INTEGER,
      end_reason   TEXT CHECK (end_reason IS NULL OR end_reason IN ('released', 'expired', 'broken', 'left', 'wait-expired')),
      end_note     TEXT,
      notice       TEXT CHECK (notice IS NULL OR notice IN ('granted', 'expired', 'broken', 'wait-expired')),
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    )
  `);
  // Added later, all nullable: a row an older build wrote has none, and its time runs from the grant as it did there.
  const columns = db.prepare("PRAGMA table_info(locks)").all() as Array<{ name: string }>;
  for (const name of ["start_by", "wait_until", "passed_over", "passed_over_at"]) {
    if (!columns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE locks ADD COLUMN ${name} INTEGER`);
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_locks_resource_state ON locks(resource, state, created_at)");
  // One live claim per session on a resource: a session that claims again renews it.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_locks_one_live_claim ON locks(resource, session_key) WHERE state IN ('held', 'waiting')",
  );
}
