/**
 * Fixtures for the fold's drop: a migrated `:memory:` 1p.db, the three retired
 * tables exactly as schema 57 created them (frozen here, because their ensure
 * functions are gone), and rows of the kinds the drop reads and must not touch.
 *
 * Raw statements on purpose: the drop works on rows an older image wrote, so
 * the fixture writes them the way that image did, not through today's stores.
 */

import { DatabaseSync } from "node:sqlite";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

/** The three retired tables as `ensureA2aOpenTables` and `ensureA2aChatInviteTable` left them at schema 57. */
export const SCHEMA_57_FOLDED_DDL = `
  CREATE TABLE IF NOT EXISTS a2a_open_publications (
    publication_id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('pending', 'open', 'suspended')),
    grant_id TEXT, token_hash TEXT UNIQUE, token_rotated_at INTEGER,
    cap_turns_per_conversation INTEGER, cap_turns_per_minute_conversation INTEGER NOT NULL,
    cap_new_conversations_per_hour_address INTEGER NOT NULL, cap_concurrent_conversations INTEGER NOT NULL,
    cap_new_conversations_per_minute INTEGER NOT NULL, cap_turns_per_minute INTEGER NOT NULL,
    cap_concurrent_streams INTEGER NOT NULL, cap_concurrent_streams_per_address INTEGER NOT NULL,
    cap_round_trip_ceiling INTEGER NOT NULL, cap_stream_deadline_ms INTEGER NOT NULL,
    cap_daily_allowance INTEGER, cap_retention_days INTEGER, origin_allowlist_json TEXT, visitor_notice TEXT,
    restore_withheld_tools INTEGER NOT NULL DEFAULT 0 CHECK (restore_withheld_tools IN (0, 1)),
    suspension_reason TEXT, suspended_at INTEGER, allowance_window_started_at INTEGER,
    counter_conversations INTEGER NOT NULL DEFAULT 0 CHECK (counter_conversations >= 0),
    counter_turns_used INTEGER NOT NULL DEFAULT 0 CHECK (counter_turns_used >= 0),
    counter_refusals INTEGER NOT NULL DEFAULT 0 CHECK (counter_refusals >= 0),
    last_refusal_reason TEXT, last_refusal_at INTEGER, opened_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS a2a_open_conversations (
    context_key TEXT PRIMARY KEY, publication_id TEXT NOT NULL,
    turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
    first_turn_at INTEGER, last_turn_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    visitor_key TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_a2a_open_conversations_publication ON a2a_open_conversations(publication_id, updated_at);
  CREATE TABLE IF NOT EXISTS a2a_chat_invites (
    invite_id TEXT PRIMARY KEY, token_digest TEXT NOT NULL UNIQUE, local_session_key TEXT NOT NULL,
    publication_id TEXT NOT NULL, max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
    uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0), revoked_at INTEGER, expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
`;

/** A migrated database with foreign keys on, as the gateway opens it. */
export function migratedFoldDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migratePlayerOneDb(db);
  return db;
}

/** Recreate the retired tables, as a schema 57 database has them or an older image puts them back. */
export function recreateFoldedTables(db: DatabaseSync): void {
  db.exec(SCHEMA_57_FOLDED_DDL);
}

export function seedGrant(
  db: DatabaseSync,
  grantId: string,
  options: { grantee?: string; publicationId?: string; state?: "active" | "revoked" } = {},
): void {
  db.prepare(
    `INSERT INTO a2a_grants (grant_id, direction, grantee_peer_id, publication_id, state, created_at, updated_at)
     VALUES (?, 'export', ?, ?, ?, 1, 1)`,
  ).run(
    grantId,
    options.grantee ?? A2A_OPEN_GRANTEE_PEER_ID,
    options.publicationId ?? "pub-1",
    options.state ?? "active",
  );
}

export function seedContext(db: DatabaseSync, contextKey: string, grantId: string): void {
  db.prepare(
    `INSERT INTO a2a_contexts
       (context_key, grant_id, role, peer_context_id, local_session_key, local_agent_id, return_route_json, state,
        late_mark_at, created_at, updated_at)
     VALUES (?, ?, 'server', ?, 'agent:shopbot:a2a:one', 'shopbot', '{}', 'active', 5, 1, 1)`,
  ).run(contextKey, grantId, contextKey);
}

/** A row of the old open table naming a grant, as an older image wrote it. */
export function seedOldOpenRow(db: DatabaseSync, publicationId: string, grantId: string | null): void {
  db.prepare(
    `INSERT INTO a2a_open_publications
       (publication_id, state, grant_id, token_hash, cap_turns_per_minute_conversation,
        cap_new_conversations_per_hour_address, cap_concurrent_conversations, cap_new_conversations_per_minute,
        cap_turns_per_minute, cap_concurrent_streams, cap_concurrent_streams_per_address, cap_round_trip_ceiling,
        cap_stream_deadline_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, 6, 10, 50, 20, 60, 50, 2, 12, 120000, 1, 1)`,
  ).run(publicationId, grantId ? "open" : "pending", grantId, grantId ? `hash-${publicationId}` : null);
}

export function seedOldInvite(db: DatabaseSync, inviteId: string): void {
  db.prepare(
    `INSERT INTO a2a_chat_invites
       (invite_id, token_digest, local_session_key, publication_id, uses, expires_at, created_at, updated_at)
     VALUES (?, ?, 'agent:advisor:a2a:room', 'pub-room', 0, 99, 1, 1)`,
  ).run(inviteId, `digest-${inviteId}`);
}

/** A share row of a fold kind, as the stores write it: owner-only, local id equal to the share id. */
export function seedShareRow(db: DatabaseSync, shareId: string, kind: "agent" | "chat" = "agent"): void {
  db.prepare(
    `INSERT INTO shares
       (local_id, share_id, kind, role, state, name, local_session_key, agent_id, owner_key_id, owner_public_key,
        owner_address, created_at, updated_at)
     VALUES (?, ?, ?, 'owner', 'active', 'Shop', ?, 'shopbot', 'key-self', 'pk-self', 'https://acme.example', 1, 1)`,
  ).run(shareId, shareId, kind, kind === "chat" ? "agent:advisor:a2a:room" : null);
}

/** A live agent share holding a grant: the share row and its link. */
export function seedAgentShare(db: DatabaseSync, shareId: string, publicationId: string, grantId: string | null): void {
  seedShareRow(db, shareId, "agent");
  db.prepare(
    `INSERT INTO share_agent_links
       (share_local_id, publication_id, link_state, grant_id, cap_turns_per_minute_conversation,
        cap_new_conversations_per_hour_address, cap_concurrent_conversations, cap_new_conversations_per_minute,
        cap_turns_per_minute, cap_concurrent_streams, cap_concurrent_streams_per_address, cap_round_trip_ceiling,
        cap_stream_deadline_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, 6, 10, 50, 20, 60, 50, 2, 12, 120000, 1, 1)`,
  ).run(shareId, publicationId, grantId ? "open" : "pending", grantId);
}

export function grantState(db: DatabaseSync, grantId: string): unknown {
  return (db.prepare("SELECT state FROM a2a_grants WHERE grant_id = ?").get(grantId) as { state?: unknown } | undefined)
    ?.state;
}

export function contextRow(db: DatabaseSync, contextKey: string): { state: unknown; late_mark_at: unknown } {
  return db.prepare("SELECT state, late_mark_at FROM a2a_contexts WHERE context_key = ?").get(contextKey) as {
    state: unknown;
    late_mark_at: unknown;
  };
}

export function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  ).map((row) => row.name);
}
