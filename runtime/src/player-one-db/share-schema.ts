import type { DatabaseSync } from "node:sqlite";

/**
 * The sharing tables in 1p.db (schema version 57, planning/shared-documents,
 * D13 and lanes/core.md "Data"). Called once from `migratePlayerOneDb`, the one
 * migration owner; a sibling module only because `schema.ts` is past any size
 * a reader holds, and every statement here is `CREATE ... IF NOT EXISTS`.
 *
 * A share is never identified by its wire id alone (security review finding
 * 1): each `shares` row has a local key this instance mints (`local_id`, equal
 * to `share_id` on an owner row), `UNIQUE (owner_key_id, share_id)` replaces a
 * unique wire id, and every child table references `local_id`.
 *
 * Every CHECK is in the CREATE because SQLite cannot add one by ALTER. Until
 * the round's deploy no instance holds v57, so a column change is an edit of
 * these statements; after it, a column is a PRAGMA-guarded ALTER in its own
 * ensure helper (`schema.test.ts`).
 *
 * `share_sends`, `share_chat_wake` and `share_chat_budget` carry the columns
 * the files-and-wake lane asked for (its plan, "Data and wire shapes"); that
 * lane writes their SQL, this file owns their DDL (Q13).
 */
export function ensureShareTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shares (
      local_id               TEXT PRIMARY KEY,
      share_id               TEXT NOT NULL,
      kind                   TEXT NOT NULL CHECK (kind IN ('files', 'agent', 'chat')),
      role                   TEXT NOT NULL CHECK (role IN ('owner', 'member')),
      state                  TEXT NOT NULL CHECK (state IN ('asked', 'active', 'refused', 'left', 'removed', 'ended', 'expired')),
      name                   TEXT NOT NULL,
      local_session_key      TEXT,
      asked_from_session_key TEXT,
      agent_id               TEXT NOT NULL,
      link_digest            TEXT UNIQUE,
      link_generation        INTEGER NOT NULL DEFAULT 0 CHECK (link_generation >= 0),
      link_rotated_at        INTEGER,
      expires_at             INTEGER,
      self_participant_id    TEXT,
      owner_participant_id   TEXT,
      owner_key_id           TEXT NOT NULL,
      owner_public_key       TEXT NOT NULL,
      owner_address          TEXT NOT NULL,
      claimed_sender         TEXT,
      request_id             TEXT,
      roster_number          INTEGER NOT NULL DEFAULT 0 CHECK (roster_number >= 0),
      roster_json            TEXT CHECK (roster_json IS NULL OR json_valid(roster_json)),
      roster_signature       TEXT,
      show_presence          INTEGER NOT NULL DEFAULT 1 CHECK (show_presence IN (0, 1)),
      request_bell_at        INTEGER,
      leave_attempts         INTEGER NOT NULL DEFAULT 0 CHECK (leave_attempts >= 0),
      leave_next_at          INTEGER,
      leave_settled_at       INTEGER,
      rev                    INTEGER NOT NULL DEFAULT 0,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL,
      ended_at               INTEGER,
      UNIQUE (owner_key_id, share_id)
    );
    CREATE INDEX IF NOT EXISTS idx_shares_wire ON shares(share_id);
    CREATE INDEX IF NOT EXISTS idx_shares_session ON shares(local_session_key, state);
    CREATE INDEX IF NOT EXISTS idx_shares_asked_from ON shares(asked_from_session_key);
    CREATE INDEX IF NOT EXISTS idx_shares_expiry ON shares(expires_at) WHERE expires_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS share_requests (
      request_id         TEXT PRIMARY KEY,
      share_local_id     TEXT NOT NULL REFERENCES shares(local_id) ON DELETE CASCADE,
      link_generation    INTEGER NOT NULL,
      asker_key_id       TEXT NOT NULL,
      asker_public_key   TEXT NOT NULL,
      asker_address      TEXT NOT NULL,
      client_address     TEXT,
      profile_json       TEXT NOT NULL CHECK (json_valid(profile_json)),
      agent_json         TEXT NOT NULL CHECK (json_valid(agent_json)),
      claimed_sender     TEXT,
      state              TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'refused', 'expired')),
      participant_id     TEXT,
      refusal_attempts   INTEGER NOT NULL DEFAULT 0 CHECK (refusal_attempts BETWEEN 0 AND 2),
      refusal_settled_at INTEGER,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL,
      answered_at        INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_share_requests_pending
      ON share_requests(share_local_id, asker_key_id) WHERE state = 'pending';
    CREATE INDEX IF NOT EXISTS idx_share_requests_share ON share_requests(share_local_id, state, created_at);
    CREATE INDEX IF NOT EXISTS idx_share_requests_refused
      ON share_requests(share_local_id, asker_key_id, link_generation) WHERE state = 'refused';
    CREATE INDEX IF NOT EXISTS idx_share_requests_client
      ON share_requests(share_local_id, client_address) WHERE state = 'pending';

    CREATE TABLE IF NOT EXISTS share_roster (
      share_local_id      TEXT NOT NULL REFERENCES shares(local_id) ON DELETE CASCADE,
      participant_id      TEXT NOT NULL,
      key_id              TEXT NOT NULL,
      public_key          TEXT NOT NULL,
      address             TEXT NOT NULL,
      profile_json        TEXT NOT NULL CHECK (json_valid(profile_json)),
      agent_json          TEXT NOT NULL CHECK (json_valid(agent_json)),
      is_owner            INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)),
      is_self             INTEGER NOT NULL DEFAULT 0 CHECK (is_self IN (0, 1)),
      joined_at           INTEGER NOT NULL,
      acked_roster_number INTEGER NOT NULL DEFAULT 0 CHECK (acked_roster_number >= 0),
      push_attempts       INTEGER NOT NULL DEFAULT 0 CHECK (push_attempts >= 0),
      next_push_at        INTEGER,
      presence_turn       TEXT CHECK (presence_turn IS NULL OR presence_turn IN ('running', 'idle')),
      presence_at         INTEGER,
      last_active_at      INTEGER,
      avatar_key          TEXT,
      PRIMARY KEY (share_local_id, participant_id),
      UNIQUE (share_local_id, key_id)
    );
    CREATE INDEX IF NOT EXISTS idx_share_roster_push ON share_roster(next_push_at) WHERE next_push_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS share_documents (
      share_local_id          TEXT NOT NULL REFERENCES shares(local_id) ON DELETE CASCADE,
      filename                TEXT NOT NULL,
      name_key                TEXT NOT NULL,
      state                   TEXT NOT NULL CHECK (state IN ('on', 'off', 'dropped')),
      workspace_id            TEXT,
      path                    TEXT,
      added_by_participant_id TEXT NOT NULL,
      base_sha256             TEXT,
      created_at              INTEGER NOT NULL,
      updated_at              INTEGER NOT NULL,
      PRIMARY KEY (share_local_id, filename),
      UNIQUE (share_local_id, name_key)
    );

    CREATE TABLE IF NOT EXISTS share_sends (
      share_local_id           TEXT NOT NULL REFERENCES shares(local_id) ON DELETE CASCADE,
      send_id                  TEXT NOT NULL,
      sender_participant_id    TEXT NOT NULL,
      direction                TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
      filename                 TEXT NOT NULL,
      note                     TEXT NOT NULL DEFAULT '',
      details_json             TEXT CHECK (details_json IS NULL OR json_valid(details_json)),
      sha256                   TEXT NOT NULL,
      built_on_sha256          TEXT,
      size_bytes               INTEGER NOT NULL CHECK (size_bytes >= 0),
      media_type               TEXT,
      reason                   TEXT NOT NULL DEFAULT 'send' CHECK (reason IN ('send', 'fetch', 'join')),
      requester_participant_id TEXT,
      recipients_json          TEXT CHECK (recipients_json IS NULL OR json_valid(recipients_json)),
      set_id                   TEXT,
      incoming_path            TEXT,
      state                    TEXT NOT NULL CHECK (state IN ('sent', 'fetched', 'announced', 'fetching', 'arrived', 'failed', 'expired', 'refused')),
      state_reason             TEXT,
      waiting                  INTEGER NOT NULL DEFAULT 0 CHECK (waiting IN (0, 1)),
      entry_written            INTEGER NOT NULL DEFAULT 0 CHECK (entry_written IN (0, 1)),
      created_at               INTEGER NOT NULL,
      updated_at               INTEGER NOT NULL,
      PRIMARY KEY (share_local_id, sender_participant_id, send_id)
    );
    CREATE INDEX IF NOT EXISTS idx_share_sends_doc ON share_sends(share_local_id, filename, created_at);
    CREATE INDEX IF NOT EXISTS idx_share_sends_waiting ON share_sends(share_local_id, sender_participant_id) WHERE waiting = 1;

    CREATE TABLE IF NOT EXISTS share_chat_wake (
      local_session_key   TEXT NOT NULL,
      share_local_id      TEXT NOT NULL REFERENCES shares(local_id) ON DELETE CASCADE,
      sender_instance_key TEXT NOT NULL,
      always              INTEGER NOT NULL DEFAULT 0 CHECK (always IN (0, 1)),
      always_set_at       INTEGER,
      always_set_by       TEXT CHECK (always_set_by IS NULL OR always_set_by IN ('operator', 'decision')),
      join_wake_once      INTEGER NOT NULL DEFAULT 0 CHECK (join_wake_once IN (0, 1)),
      waiting_messages    INTEGER NOT NULL DEFAULT 0 CHECK (waiting_messages >= 0),
      waiting_bytes       INTEGER NOT NULL DEFAULT 0 CHECK (waiting_bytes >= 0),
      waiting_since       INTEGER,
      last_arrival_at     INTEGER,
      sender_label        TEXT,
      bell_since          INTEGER,
      updated_at          INTEGER NOT NULL,
      PRIMARY KEY (local_session_key, share_local_id, sender_instance_key)
    );

    CREATE TABLE IF NOT EXISTS share_chat_budget (
      local_session_key     TEXT PRIMARY KEY,
      last_remote_start_at  INTEGER,
      day_window_started_at INTEGER,
      day_count             INTEGER NOT NULL DEFAULT 0 CHECK (day_count >= 0),
      day_limit             INTEGER DEFAULT 100 CHECK (day_limit IS NULL OR day_limit > 0),
      spent_notice_window   INTEGER,
      due_at                INTEGER,
      chain_id              TEXT,
      chain_hop             INTEGER NOT NULL DEFAULT 0 CHECK (chain_hop >= 0),
      last_injection_at     INTEGER,
      injection_run_id      TEXT,
      injection_counts_json TEXT CHECK (injection_counts_json IS NULL OR json_valid(injection_counts_json)),
      updated_at            INTEGER NOT NULL
    );

    -- Not a schema version of its own, nor are announce_answer and entry_json below: all are made at every open, touch
    -- no row that is there, and older code ignores them, so an update that brings them need not copy the database first.
    CREATE TABLE IF NOT EXISTS share_messages_kept (
      idempotency_key   TEXT PRIMARY KEY,
      share_local_id    TEXT NOT NULL REFERENCES shares(local_id) ON DELETE CASCADE,
      local_session_key TEXT NOT NULL,
      text              TEXT NOT NULL,
      provenance_json   TEXT NOT NULL CHECK (json_valid(provenance_json)),
      created_at        INTEGER NOT NULL
    );
  `);
  ensureShareSendAnswerColumn(db);
  ensureShareKeptEntryColumn(db);
}

/** What the member that announced a send was answered (`sharing/sends.ts`); null on rows from before it. */
function ensureShareSendAnswerColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(share_sends)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "announce_answer")) {
    db.exec("ALTER TABLE share_sends ADD COLUMN announce_answer TEXT");
  }
}

/** A share's own line on its way into a chat (`sharing/kept-messages.ts`), as its entry; null for a member's words. */
function ensureShareKeptEntryColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(share_messages_kept)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "entry_json")) {
    db.exec("ALTER TABLE share_messages_kept ADD COLUMN entry_json TEXT");
  }
}

/** The eight tables `ensureShareTables` creates, for the census and the migration test. */
export const SHARE_TABLE_NAMES = [
  "shares",
  "share_requests",
  "share_roster",
  "share_documents",
  "share_sends",
  "share_chat_wake",
  "share_chat_budget",
  "share_messages_kept",
] as const;
