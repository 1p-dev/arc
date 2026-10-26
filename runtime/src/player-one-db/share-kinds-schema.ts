import type { DatabaseSync } from "node:sqlite";

/**
 * The share kinds' own tables in 1p.db (schema version 58, the fold of public
 * links and chat invites into the share store; planning/shared-documents D13,
 * lanes/fold.md F2). Called once from `migratePlayerOneDb`, the one migration
 * owner, right after core's `ensureShareTables`; a sibling module only because
 * `schema.ts` is past any size a reader holds.
 *
 * A public link is a share of kind `agent` and a chat invite a share of kind
 * `chat`: the `shares` row holds what every share has (who owns it, its name,
 * its link digest and generation, its state and expiry), and these tables hold
 * only what one kind needs. Each references `shares(local_id)`, core's local
 * key (security review finding 1), with `ON DELETE CASCADE`, so ending a public
 * link by deleting its share row takes its terms and its conversations with it.
 * Both kinds are owner-only, so `local_id` equals the wire id on every row here.
 *
 * Every CHECK is in the CREATE because SQLite cannot add one by ALTER. Until
 * the round's deploy no instance holds v58, so a column change is an edit of
 * these statements; after it, a column is a PRAGMA-guarded ALTER.
 */
export function ensureShareKindTables(db: DatabaseSync): void {
  db.exec(`
    -- A public link's terms and counters: the old open publication row, less
    -- what the share row now holds (the token digest, its rotation, the name).
    CREATE TABLE IF NOT EXISTS share_agent_links (
      share_local_id                         TEXT PRIMARY KEY REFERENCES shares(local_id) ON DELETE CASCADE,
      publication_id                         TEXT NOT NULL UNIQUE,
      -- pending: a link being opened, with no grant and no digest, admitting nobody.
      link_state                             TEXT NOT NULL CHECK (link_state IN ('pending', 'open', 'suspended')),
      -- The @open grant. NULL while pending.
      grant_id                               TEXT,
      -- NULLABLE, AND NULL MEANS UNLIMITED: the three limits the operator
      -- chooses (ruling, 2026-09-20). The guards under them are abuse
      -- protection and stay NOT NULL; a2a/open/limits.ts owns "is a limit set"
      -- (no backticks in here: this comment lives inside a template literal).
      cap_turns_per_conversation             INTEGER,
      cap_turns_per_minute_conversation      INTEGER NOT NULL,
      cap_new_conversations_per_hour_address INTEGER NOT NULL,
      cap_concurrent_conversations           INTEGER NOT NULL,
      cap_new_conversations_per_minute       INTEGER NOT NULL,
      cap_turns_per_minute                   INTEGER NOT NULL,
      cap_concurrent_streams                 INTEGER NOT NULL,
      cap_concurrent_streams_per_address     INTEGER NOT NULL,
      cap_round_trip_ceiling                 INTEGER NOT NULL,
      cap_stream_deadline_ms                 INTEGER NOT NULL,
      cap_daily_allowance                    INTEGER,
      cap_retention_days                     INTEGER,
      -- Web origins a browser request must arrive from, as a JSON array; NULL is any.
      origin_allowlist_json                  TEXT,
      visitor_notice                         TEXT,
      restore_withheld_tools                 INTEGER NOT NULL DEFAULT 0 CHECK (restore_withheld_tools IN (0, 1)),
      suspension_reason                      TEXT,
      suspended_at                           INTEGER,
      -- The rolling twenty-four hours runs from first use, not from midnight.
      allowance_window_started_at            INTEGER,
      counter_conversations                  INTEGER NOT NULL DEFAULT 0 CHECK (counter_conversations >= 0),
      counter_turns_used                     INTEGER NOT NULL DEFAULT 0 CHECK (counter_turns_used >= 0),
      counter_refusals                       INTEGER NOT NULL DEFAULT 0 CHECK (counter_refusals >= 0),
      last_refusal_reason                    TEXT,
      last_refusal_at                        INTEGER,
      opened_at                              INTEGER,
      created_at                             INTEGER NOT NULL,
      updated_at                             INTEGER NOT NULL
    );

    -- One public-link conversation and its durable turn count: the primary cap
    -- bucket, durable for the reason a2a_contexts.chain_hop is (a visitor's
    -- conversation has no local human to reset its chain). Keyed by the
    -- context key the correlation module mints, and gone with its link.
    CREATE TABLE IF NOT EXISTS share_agent_conversations (
      context_key    TEXT PRIMARY KEY,
      publication_id TEXT NOT NULL REFERENCES share_agent_links(publication_id) ON DELETE CASCADE,
      turns_used     INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
      first_turn_at  INTEGER,
      last_turn_at   INTEGER,
      -- The keyed digest a declared visitor id is filed under, never the id.
      visitor_key    TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_share_agent_conversations_publication
      ON share_agent_conversations(publication_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_share_agent_conversations_visitor
      ON share_agent_conversations(publication_id, visitor_key)
      WHERE visitor_key IS NOT NULL;

    -- A chat invite's room: the hosted chat is the share row's local session
    -- key, its expiry and end are the share row's; this holds the publication
    -- a joiner's grant must be for and the use count, raised by one
    -- conditional UPDATE so two joins racing the last use cannot both have it.
    CREATE TABLE IF NOT EXISTS share_rooms (
      share_local_id TEXT PRIMARY KEY REFERENCES shares(local_id) ON DELETE CASCADE,
      publication_id TEXT NOT NULL,
      max_uses       INTEGER CHECK (max_uses IS NULL OR max_uses >= 1),
      uses           INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0)
    );
  `);
}

/** The three tables `ensureShareKindTables` creates, children before their parents. */
export const SHARE_KIND_TABLE_NAMES = ["share_agent_conversations", "share_agent_links", "share_rooms"] as const;
