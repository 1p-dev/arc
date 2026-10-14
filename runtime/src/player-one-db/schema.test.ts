import { describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../memory/sqlite.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "../projects/types.js";
import { PLAYER_ONE_DB_SCHEMA_VERSION, migratePlayerOneDb } from "./schema.js";

/**
 * The version is READ, never restated.
 *
 * It was a literal `44` in eight places, which is the thing the constant's own
 * docstring warns against: the next migration turns all eight red and reads as
 * a regression in whatever else that commit touched. Three lanes appended a
 * schema version in one round, and each of them would have paid for it.
 */

describe("1p.db schema", () => {
  it("creates the A2A sharing tables and keeps the live-grant uniqueness", () => {
    // Five facts with five lifecycles. The live-grant index is the load-bearing
    // part: it must refuse a second live grant for the same triple while still
    // allowing a fresh approval after a revocation, so revoke stays terminal
    // and the audit trail keeps every past grant.
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'a2a_%' ORDER BY name")
      .all();
    expect(tables).toEqual([
      { name: "a2a_chat_invites" },
      { name: "a2a_content_grants" },
      { name: "a2a_contexts" },
      { name: "a2a_file_transfers" },
      { name: "a2a_grants" },
      { name: "a2a_imported_agents" },
      { name: "a2a_open_conversations" },
      { name: "a2a_open_publications" },
      { name: "a2a_pairing_requests" },
      { name: "a2a_peers" },
      { name: "a2a_published_agents" },
      { name: "a2a_seen_nonces" },
      { name: "a2a_tasks" },
    ]);

    // THE RETURN ADDRESS, on the grant and on the pending request.
    //
    // A migration that runs twice must not add it twice, which is why this
    // asserts the column after `migratePlayerOneDb` has been called twice above. It
    // is nullable on purpose: an instance with no public URL gives no address,
    // holds conversations anyway, and simply cannot be sent a later follow-up.
    const columnNames = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
    expect(columnNames("a2a_grants")).toContain("return_origin");
    expect(columnNames("a2a_pairing_requests")).toContain("return_origin");

    // THE OPEN PUBLICATION, and the three facts about its shape that matter to
    // anything reading the table with `sqlite3` rather than through the store.
    //
    // The caps are columns with no SQL default, because the defaults have ONE
    // owner in `a2a/open/types.ts` and the insert always supplies them; a copy
    // here would go stale the first time an operator decision moved one. The
    // token hash is UNIQUE, so the open route's lookup is an index probe rather
    // than a scan, and NULL is distinct in a SQLite unique index, which is what
    // lets every pending row carry no hash at once.
    const openColumns = columnNames("a2a_open_publications");
    for (const column of [
      "state",
      "grant_id",
      "token_hash",
      "cap_daily_allowance",
      "cap_round_trip_ceiling",
      "cap_retention_days",
      "origin_allowlist_json",
      "visitor_notice",
      "restore_withheld_tools",
      "suspension_reason",
      "allowance_window_started_at",
      "counter_conversations",
      "counter_turns_used",
      "counter_refusals",
      "last_refusal_reason",
    ]) {
      expect(openColumns, column).toContain(column);
    }
    const insertOpen = (publicationId: string, tokenHash: string | null): void => {
      db.prepare(
        `INSERT INTO a2a_open_publications
           (publication_id, state, token_hash,
            cap_turns_per_conversation, cap_turns_per_minute_conversation,
            cap_new_conversations_per_hour_address, cap_concurrent_conversations,
            cap_new_conversations_per_minute, cap_turns_per_minute, cap_concurrent_streams,
            cap_concurrent_streams_per_address, cap_round_trip_ceiling, cap_stream_deadline_ms,
            cap_daily_allowance, cap_retention_days, created_at, updated_at)
         VALUES (?, 'pending', ?, 20, 6, 10, 50, 20, 60, 50, 2, 12, 120000, 100, 30, 0, 0)`,
      ).run(publicationId, tokenHash);
    };
    insertOpen("p-open-1", null);
    insertOpen("p-open-2", null);
    insertOpen("p-open-3", "hash-1");
    // Two pending rows with no hash coexist; a second row with the SAME hash
    // cannot, which is what makes the lookup a point query.
    expect(() => insertOpen("p-open-4", "hash-1")).toThrow();
    expect(db.prepare("SELECT count(*) AS n FROM a2a_open_publications").get()).toEqual({ n: 3 });
    // And the state really is constrained, so a build that does not recognise a
    // value cannot have written one.
    expect(() =>
      db
        .prepare(
          `INSERT INTO a2a_open_publications
             (publication_id, state,
              cap_turns_per_conversation, cap_turns_per_minute_conversation,
              cap_new_conversations_per_hour_address, cap_concurrent_conversations,
              cap_new_conversations_per_minute, cap_turns_per_minute, cap_concurrent_streams,
              cap_concurrent_streams_per_address, cap_round_trip_ceiling, cap_stream_deadline_ms,
              cap_daily_allowance, cap_retention_days, created_at, updated_at)
           VALUES ('p-open-6', 'closed', 20, 6, 10, 50, 20, 60, 50, 2, 12, 120000, 100, 30, 0, 0)`,
        )
        .run(),
    ).toThrow();

    // THE PER-CONVERSATION TURN COUNT, which is the one that must survive a
    // restart: it is the primary cap bucket, and counting it in memory lets a
    // visitor take 20 turns, survive a restart, take 20 more, and cross the
    // causal hop bound the derived ceiling exists to keep them under.
    const openConversationColumns = columnNames("a2a_open_conversations");
    for (const column of ["context_key", "publication_id", "turns_used", "first_turn_at", "last_turn_at"]) {
      expect(openConversationColumns, column).toContain(column);
    }
    db.prepare(
      `INSERT INTO a2a_open_conversations (context_key, publication_id, turns_used, created_at, updated_at)
       VALUES ('g1:v1', 'p-open-1', 3, 0, 0)`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO a2a_open_conversations (context_key, publication_id, turns_used, created_at, updated_at)
           VALUES ('g1:v1', 'p-open-1', 0, 0, 0)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO a2a_open_conversations (context_key, publication_id, turns_used, created_at, updated_at)
           VALUES ('g1:v2', 'p-open-1', -1, 0, 0)`,
        )
        .run(),
    ).toThrow();

    const insertGrant = db.prepare(
      `INSERT INTO a2a_grants
         (grant_id, direction, grantee_peer_id, publication_id, state, created_at, updated_at)
       VALUES (?, ?, 'peer-1', 'pub-1', ?, 0, 0)`,
    );
    insertGrant.run("g1", "export", "active");
    expect(() => insertGrant.run("g2", "export", "pending")).toThrow();
    // The other direction is a different grant and is allowed alongside it.
    insertGrant.run("g3", "import", "active");

    db.prepare("UPDATE a2a_grants SET state = 'revoked' WHERE grant_id = 'g1'").run();
    insertGrant.run("g4", "export", "pending");
    expect(db.prepare("SELECT count(*) AS n FROM a2a_grants").get()).toEqual({ n: 3 });

    // One registration per grant, and one grant per registration.
    db.prepare("INSERT INTO a2a_imported_agents (local_agent_id, grant_id, created_at) VALUES ('a', 'g3', 0)").run();
    expect(() =>
      db.prepare("INSERT INTO a2a_imported_agents (local_agent_id, grant_id, created_at) VALUES ('b', 'g3', 0)").run(),
    ).toThrow();

    // A peer is its key. Two rows cannot claim one key.
    const insertPeer = db.prepare(
      "INSERT INTO a2a_peers (peer_id, key_id, public_key, is_self, created_at, updated_at) VALUES (?, ?, 'pk', 0, 0, 0)",
    );
    insertPeer.run("p1", "key-a");
    expect(() => insertPeer.run("p2", "key-a")).toThrow();

    // Host ids are namespaced by peer: the same name on two hosts is two rows.
    const insertPublication = db.prepare(
      `INSERT INTO a2a_published_agents (publication_id, host_peer_id, host_agent_id, created_at, updated_at)
       VALUES (?, ?, 'researcher', 0, 0)`,
    );
    insertPublication.run("pub-a", "p1");
    insertPublication.run("pub-b", "p2");
    expect(() => insertPublication.run("pub-c", "p1")).toThrow();

    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    db.close();
  });

  it("keeps a content grant's authority on the connection grant and its ownership on one column", () => {
    // A content grant is a share, not an authority: `grant_id` is the only
    // thing on the row that decides who may fetch it, and the peer and the
    // publication are read from THAT grant. The other load-bearing column is
    // `owned_temp_path`, which is the reaper's whole branch -- NULL means the
    // source is the user's own file and nothing may delete it.
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const columns = (db.prepare("PRAGMA table_info(a2a_content_grants)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    for (const required of [
      "grant_id",
      "local_actor_agent_id",
      "source_kind",
      "source_workspace_id",
      "source_path",
      "content_sha256",
      "size_bytes",
      "chunk_bytes",
      "chunk_hashes",
      "chunk_count",
      "source_mtime",
      "owned_temp_path",
      "state",
      "expires_at",
    ]) {
      expect(columns).toContain(required);
    }

    const insert = db.prepare(
      `INSERT INTO a2a_content_grants
         (content_grant_id, grant_id, local_actor_agent_id, source_kind, source_workspace_id, source_path,
          file_name, media_type, content_sha256, size_bytes, chunk_bytes, chunk_hashes, chunk_count,
          source_mtime, state, expires_at, created_at, updated_at)
       VALUES (?, 'g1', 'general', 'workspace_file', 'ws-1', 'notes/plan.md',
               'plan.md', 'text/markdown', 'abc', ?, 1048576, '', 1, 0, ?, ?, 0, 0)`,
    );
    insert.run("a2a_one", 10, "active", 100);
    insert.run("a2a_two", 0, "revoked", 100);
    // A state this build does not know is refused by the table, not coerced.
    expect(() => insert.run("a2a_three", 10, "suspended", 100)).toThrow();
    // A negative length is not a file.
    expect(() => insert.run("a2a_four", -1, "active", 100)).toThrow();

    // The reaper's predicate is expiry alone, and it can see which rows carry a
    // file of ours: both of these do not, so nothing of the user's is at risk.
    const expired = db
      .prepare("SELECT content_grant_id, owned_temp_path FROM a2a_content_grants WHERE expires_at <= 200")
      .all();
    expect(expired).toEqual([
      { content_grant_id: "a2a_one", owned_temp_path: null },
      { content_grant_id: "a2a_two", owned_temp_path: null },
    ]);
    db.close();
  });

  it("gives a publication a share token and a description, and refuses two rows the same token", () => {
    // The unguessable link, and the words on the card behind it. The index is
    // the load-bearing part and it is PARTIAL on purpose: a publication written
    // before share tokens existed has none, and every one of those rows would
    // collide with every other on NULL under an ordinary unique index.
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);

    const columns = (db.prepare("PRAGMA table_info(a2a_published_agents)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    expect(columns).toEqual(expect.arrayContaining(["share_token", "share_description"]));

    const insert = db.prepare(
      `INSERT INTO a2a_published_agents
         (publication_id, host_peer_id, host_agent_id, share_token, share_description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1)`,
    );
    insert.run("pub-a", "peer-1", "alpha", "t".repeat(43), "for the people we share it with");
    // Two rows with no token are ordinary, and a partial index is what allows it.
    insert.run("pub-b", "peer-1", "beta", null, null);
    insert.run("pub-c", "peer-1", "gamma", null, null);
    // The same token twice is not.
    expect(() => insert.run("pub-d", "peer-2", "delta", "t".repeat(43), null)).toThrow();

    db.close();
  });

  it("keeps two reciprocal conversations apart when both sides choose the same ids", () => {
    // The reciprocal-collision rule as a schema constraint rather than as
    // anyone's care: two grants that deliberately pick the same context id and
    // the same task id are two rows, because both keys are grant-scoped.
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);

    const insertContext = db.prepare(
      `INSERT INTO a2a_contexts
         (context_key, grant_id, role, peer_context_id, local_session_key, local_agent_id,
          return_route_json, state, created_at, updated_at)
       VALUES (?, ?, ?, 'ctx-shared', ?, ?, '{}', 'active', 0, 0)`,
    );
    insertContext.run("grant-a:ctx-shared", "grant-a", "client", "agent:acme-researcher:main", "acme-researcher");
    insertContext.run("grant-b:ctx-shared", "grant-b", "server", "agent:wanda:main", "wanda");
    expect(db.prepare("SELECT count(*) AS n FROM a2a_contexts").get()).toEqual({ n: 2 });
    // The same grant cannot hold the same peer context twice.
    expect(() =>
      insertContext.run("grant-a:ctx-shared-2", "grant-a", "client", "agent:acme-researcher:main", "acme-researcher"),
    ).toThrow();

    const insertTask = db.prepare(
      `INSERT INTO a2a_tasks (task_key, context_key, grant_id, peer_task_id, state, created_at, updated_at)
       VALUES (?, ?, ?, 'task-shared', 'working', 0, 0)`,
    );
    insertTask.run("grant-a:task-shared", "grant-a:ctx-shared", "grant-a");
    insertTask.run("grant-b:task-shared", "grant-b:ctx-shared", "grant-b");
    expect(db.prepare("SELECT count(*) AS n FROM a2a_tasks").get()).toEqual({ n: 2 });
    expect(() => insertTask.run("grant-a:task-again", "grant-a:ctx-shared", "grant-a")).toThrow();

    // A role outside the vocabulary, and an unparseable return route, are both
    // refused by the table rather than read back as a default.
    expect(() =>
      db
        .prepare(
          `INSERT INTO a2a_contexts
             (context_key, grant_id, role, peer_context_id, local_session_key, local_agent_id,
              return_route_json, state, created_at, updated_at)
           VALUES ('grant-c:x', 'grant-c', 'relay', 'x', 'k', 'a', '{}', 'active', 0, 0)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO a2a_contexts
             (context_key, grant_id, role, peer_context_id, local_session_key, local_agent_id,
              return_route_json, state, created_at, updated_at)
           VALUES ('grant-c:y', 'grant-c', 'client', 'y', 'k', 'a', 'not json', 'active', 0, 0)`,
        )
        .run(),
    ).toThrow();

    db.close();
  });

  it("creates the disposable gateway chat-history cache", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chat_history_%' ORDER BY name")
      .all();
    expect(tables).toEqual([{ name: "chat_history_index" }, { name: "chat_history_offsets" }]);
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    expect(db.prepare("PRAGMA table_info(chat_history_offsets)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "entryId", type: "TEXT" }),
        expect.objectContaining({ name: "turnNo", type: "INTEGER" }),
      ]),
    );
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'table'
              AND name IN ('entry_aliases', 'session_turn_state', 'session_locator_state', 'compaction_reports')
            ORDER BY name`,
        )
        .all(),
    ).toEqual([
      { name: "compaction_reports" },
      { name: "entry_aliases" },
      { name: "session_locator_state" },
      { name: "session_turn_state" },
    ]);
    expect(db.prepare("PRAGMA table_info(session_locator_state)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "reportState", type: "TEXT" }),
        expect.objectContaining({ name: "reportCursorBytes", type: "INTEGER" }),
        expect.objectContaining({ name: "reportFileDev", type: "TEXT" }),
        expect.objectContaining({ name: "reportFileIno", type: "TEXT" }),
        expect.objectContaining({ name: "reportSkipLine", dflt_value: "0" }),
        expect.objectContaining({ name: "reportTranscriptPath", type: "TEXT" }),
        expect.objectContaining({ name: "reportUpdatedAt", type: "TEXT" }),
        expect.objectContaining({ name: "reportAttempts", dflt_value: "0" }),
        expect.objectContaining({ name: "reportLastError", type: "TEXT" }),
        expect.objectContaining({ name: "reportPruneSessionId", type: "TEXT" }),
        expect.objectContaining({ name: "reportPruneThroughRowId", type: "INTEGER" }),
      ]),
    );
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'index'
              AND name IN (
                'idx_chat_history_offsets_entry_id',
                'idx_compaction_reports_created_at',
                'idx_chat_history_index_schema_version',
                'idx_session_locator_state_state'
              )
            ORDER BY name`,
        )
        .all(),
    ).toEqual([
      { name: "idx_chat_history_index_schema_version" },
      { name: "idx_chat_history_offsets_entry_id" },
      { name: "idx_compaction_reports_created_at" },
      { name: "idx_session_locator_state_state" },
    ]);
    // The cold catch-up's guard must be an index probe, never a table scan:
    // on a converged install this question is asked on every locator tick.
    expect(
      db
        .prepare("EXPLAIN QUERY PLAN SELECT 1 FROM chat_history_index WHERE schemaVersion < ? LIMIT 1")
        .all(7)
        .map((row) => String((row as { detail?: unknown }).detail)),
    ).toEqual([expect.stringContaining("idx_chat_history_index_schema_version")]);
    expect(db.prepare("PRAGMA table_info(session_index)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "lastExternalUserAt" }),
        expect.objectContaining({ name: "isArchived", dflt_value: "0" }),
        expect.objectContaining({ name: "contextProjectionSource", dflt_value: null }),
      ]),
    );
    db.close();
  });

  it("adds durable report-repair cursors to an existing locator state table", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    for (const column of [
      "reportState",
      "reportCursorBytes",
      "reportFileDev",
      "reportFileIno",
      "reportSkipLine",
      "reportTranscriptPath",
      "reportUpdatedAt",
      "reportAttempts",
      "reportLastError",
      "reportPruneSessionId",
      "reportPruneThroughRowId",
    ]) {
      db.exec(`ALTER TABLE session_locator_state DROP COLUMN ${column}`);
    }
    db.prepare("UPDATE player_one_meta SET value = '32' WHERE key = 'schema_version'").run();

    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(session_locator_state)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "reportState" }),
        expect.objectContaining({ name: "reportCursorBytes" }),
        expect.objectContaining({ name: "reportFileDev" }),
        expect.objectContaining({ name: "reportFileIno" }),
        expect.objectContaining({ name: "reportSkipLine" }),
        expect.objectContaining({ name: "reportTranscriptPath" }),
        expect.objectContaining({ name: "reportUpdatedAt" }),
        expect.objectContaining({ name: "reportAttempts" }),
        expect.objectContaining({ name: "reportLastError" }),
        expect.objectContaining({ name: "reportPruneSessionId" }),
        expect.objectContaining({ name: "reportPruneThroughRowId" }),
      ]),
    );
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    db.close();
  });

  it("adds the external-user activity timestamp to an existing chat catalogue", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE session_index DROP COLUMN lastExternalUserAt");
    db.prepare("UPDATE player_one_meta SET value = '28' WHERE key = 'schema_version'").run();

    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(session_index)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "lastExternalUserAt" })]),
    );
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    db.close();
  });

  it("adds the reply poke address to an existing conversation table and keeps its rows", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    // The real migration, then what version 51 added taken away again, so the
    // starting point is what a version 50 instance really has on disk.
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE a2a_contexts DROP COLUMN reply_poke_url");
    db.prepare(
      `INSERT INTO a2a_contexts
         (context_key, grant_id, role, peer_context_id, local_session_key, local_agent_id,
          return_route_json, state, created_at, updated_at)
       VALUES ('g1:ctx', 'g1', 'server', 'ctx', 'agent:general:a2a:one', 'general', '{}', 'active', 1, 1)`,
    ).run();
    db.prepare("UPDATE player_one_meta SET value = '50' WHERE key = 'schema_version'").run();

    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(a2a_contexts)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "reply_poke_url", notnull: 0, dflt_value: null })]),
    );
    expect(db.prepare("SELECT context_key, reply_poke_url FROM a2a_contexts").all()).toEqual([
      { context_key: "g1:ctx", reply_poke_url: null },
    ]);
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    // And a second boot changes nothing: the column add is asked, not assumed.
    migratePlayerOneDb(db);
    expect(
      (db.prepare("PRAGMA table_info(a2a_contexts)").all() as Array<{ name: string }>).filter(
        (column) => column.name === "reply_poke_url",
      ),
    ).toHaveLength(1);
    db.close();
  });

  it("ends every pairing request in flight at the move to pairing wire 4, once, and touches no connection", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    // The real migration, then what pairing wire 4 added taken away again, so
    // the starting point is what a wire 3 instance really has on disk: a
    // pending request holding a derived code, beside a connection that works.
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE a2a_pairing_requests DROP COLUMN requester_proof");
    db.exec("ALTER TABLE a2a_pairing_requests DROP COLUMN owner_proof");
    const insertRequest = (requestId: string): void => {
      db.prepare(
        `INSERT INTO a2a_pairing_requests
           (request_id, direction, grantee_peer_id, publication_id, code_hash, attempts, created_at, expires_at)
         VALUES (?, 'export', 'peer-1', 'pub-1', 'a-wire-3-code-hash', 0, 1, 9999999999999)`,
      ).run(requestId);
    };
    insertRequest("wire-3-request");
    db.prepare(
      `INSERT INTO a2a_peers (peer_id, key_id, public_key, is_self, created_at, updated_at)
       VALUES ('peer-1', 'key-1', 'public-key-1', 0, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO a2a_grants (grant_id, direction, grantee_peer_id, publication_id, state, created_at, updated_at)
       VALUES ('wire-3-grant', 'export', 'peer-1', 'pub-1', 'active', 1, 1)`,
    ).run();
    const before = {
      peers: db.prepare("SELECT * FROM a2a_peers").all(),
      grants: db.prepare("SELECT * FROM a2a_grants").all(),
    };

    migratePlayerOneDb(db);

    // The request is gone: it holds no proof, so under wire 4 it could be
    // neither approved nor claimed, and a person simply asks again.
    expect(db.prepare("SELECT request_id FROM a2a_pairing_requests").all()).toEqual([]);
    // EXISTING CONNECTIONS ARE UNTOUCHED, byte for byte.
    expect(db.prepare("SELECT * FROM a2a_peers").all()).toEqual(before.peers);
    expect(db.prepare("SELECT * FROM a2a_grants").all()).toEqual(before.grants);
    for (const column of ["requester_proof", "owner_proof"]) {
      expect(db.prepare("PRAGMA table_info(a2a_pairing_requests)").all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: column, notnull: 0, dflt_value: null })]),
      );
    }

    // ONCE. A request made after the move is a wire 4 one, and the next boot
    // must not take it away.
    insertRequest("wire-4-request");
    migratePlayerOneDb(db);
    expect(db.prepare("SELECT request_id FROM a2a_pairing_requests").all()).toEqual([{ request_id: "wire-4-request" }]);
    db.close();
  });

  it("adds the columns an asking request keeps a link's claims in, on every boot, and touches no row", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    // The real migration, then the claimed columns taken away again, so the
    // starting point is what the build before really has on disk. NOT behind
    // the schema version: that box has already recorded the current one, so an
    // add gated on the version would never reach it.
    migratePlayerOneDb(db);
    const claimedColumns = [
      "claimed_origin",
      "claimed_share_token",
      "claimed_host_agent_id",
      "claimed_peer_public_key",
      "claimed_label",
    ];
    for (const column of claimedColumns) {
      db.exec(`ALTER TABLE a2a_pairing_requests DROP COLUMN ${column}`);
    }
    db.prepare(
      `INSERT INTO a2a_pairing_requests
         (request_id, direction, grantee_peer_id, publication_id, code_hash, code, attempts, created_at, expires_at)
       VALUES ('asked-before', 'import', 'peer-1', 'pub-1', '', 'a-secret', 0, 1, 9999999999999)`,
    ).run();
    const before = db.prepare("SELECT * FROM a2a_pairing_requests").all();

    migratePlayerOneDb(db);

    for (const column of claimedColumns) {
      expect(db.prepare("PRAGMA table_info(a2a_pairing_requests)").all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: column, notnull: 0, dflt_value: null })]),
      );
    }
    // No row is deleted or rewritten here. What an asking row without claims
    // MEANS is the row mapper's to say (`a2a/store/pairing-requests.test.ts`).
    expect(
      db.prepare("SELECT request_id, direction, publication_id, code, claimed_origin FROM a2a_pairing_requests").all(),
    ).toEqual([
      {
        request_id: "asked-before",
        direction: "import",
        publication_id: "pub-1",
        code: "a-secret",
        claimed_origin: null,
      },
    ]);
    expect(before).toHaveLength(1);
    // And a second boot is a no-op.
    migratePlayerOneDb(db);
    expect(db.prepare("SELECT request_id FROM a2a_pairing_requests").all()).toEqual([{ request_id: "asked-before" }]);
    db.close();
  });

  it("ends the wire 3 requests even when the boot that began it died part way", () => {
    // "Once" is decided by a column being absent, so a boot that added the
    // column and died before the delete would never delete. The adds and the
    // delete are one transaction: whichever statement the process dies at, the
    // database is left as it was, and the next boot does the whole of it.
    const { DatabaseSync } = requireNodeSqlite();
    const PROOF_MIGRATION = [
      "DELETE FROM a2a_pairing_requests",
      "ADD COLUMN requester_proof",
      "ADD COLUMN owner_proof",
      "COMMIT",
    ];
    for (let dieAt = 0; dieAt < PROOF_MIGRATION.length; dieAt += 1) {
      const db = new DatabaseSync(":memory:");
      migratePlayerOneDb(db);
      db.exec("ALTER TABLE a2a_pairing_requests DROP COLUMN requester_proof");
      db.exec("ALTER TABLE a2a_pairing_requests DROP COLUMN owner_proof");
      db.prepare(
        `INSERT INTO a2a_pairing_requests
           (request_id, direction, grantee_peer_id, publication_id, code_hash, attempts, created_at, expires_at)
         VALUES ('wire-3-request', 'export', 'peer-1', 'pub-1', 'a-wire-3-code-hash', 0, 1, 9999999999999)`,
      ).run();

      // A database that dies at the chosen statement of THIS migration: counted
      // from its DELETE, so another helper's COMMIT earlier in the boot is not it.
      let reached = -1;
      let killed = false;
      const afterTheKill: string[] = [];
      const dying = new Proxy(db, {
        get(target, property) {
          if (property === "exec") {
            return (sql: string): void => {
              if (killed) {
                afterTheKill.push(sql);
              } else if (reached >= 0 || sql.includes(PROOF_MIGRATION[0])) {
                reached += 1;
                if (!sql.includes(PROOF_MIGRATION[reached] ?? "nothing follows the commit")) {
                  throw new Error(`statement ${reached} of the migration was ${sql}`);
                }
                if (reached === dieAt) {
                  killed = true;
                  throw new Error(`killed at ${PROOF_MIGRATION[dieAt]}`);
                }
              }
              target.exec(sql);
            };
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      expect(() => migratePlayerOneDb(dying), PROOF_MIGRATION[dieAt]).toThrow(/killed at/);
      // What a dying process leaves to SQLite's journal, the throw leaves to this.
      expect(afterTheKill).toEqual(["ROLLBACK"]);

      // Nothing half-done: the request is still there AND the column that
      // decides "once" is still absent, so the next boot will do it all.
      const columns = (): string[] =>
        (db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>).map(
          (column) => column.name,
        );
      expect(columns(), PROOF_MIGRATION[dieAt]).not.toContain("requester_proof");
      expect(columns(), PROOF_MIGRATION[dieAt]).not.toContain("owner_proof");
      expect(db.prepare("SELECT request_id FROM a2a_pairing_requests").all(), PROOF_MIGRATION[dieAt]).toEqual([
        { request_id: "wire-3-request" },
      ]);

      migratePlayerOneDb(db);
      expect(db.prepare("SELECT request_id FROM a2a_pairing_requests").all(), PROOF_MIGRATION[dieAt]).toEqual([]);
      expect(columns()).toEqual(expect.arrayContaining(["requester_proof", "owner_proof"]));
      db.close();
    }
  });

  it("adds the archived flag to an existing chat catalogue", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE session_index DROP COLUMN isArchived");
    db.prepare("UPDATE player_one_meta SET value = '29' WHERE key = 'schema_version'").run();

    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(session_index)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "isArchived", dflt_value: "0" })]),
    );
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    db.close();
  });

  it("adds context-projection provenance to an existing chat catalogue", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE session_index DROP COLUMN contextProjectionSource");
    db.prepare("UPDATE player_one_meta SET value = '34' WHERE key = 'schema_version'").run();

    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(session_index)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "contextProjectionSource", dflt_value: null })]),
    );
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    db.close();
  });

  it("adds the room marker's count to an existing chat catalogue, at 0 for every row it had", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE session_index DROP COLUMN participantCount");
    db.prepare("INSERT INTO session_index (sessionKey, createdAt, updatedAt) VALUES (?, ?, ?)").run(
      "agent:general:a2a:0123456789abcdef",
      "2026-09-23T00:00:00.000Z",
      "2026-09-23T00:00:00.000Z",
    );

    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(session_index)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "participantCount", dflt_value: "0", notnull: 1 })]),
    );
    expect(db.prepare("SELECT participantCount FROM session_index").get()).toEqual({ participantCount: 0 });
    expect(() => db.prepare("UPDATE session_index SET participantCount = -1").run()).toThrow(/CHECK/);
    db.close();
  });

  it("adds the chats' tabs column to an existing chat catalogue, empty for every row it had (planning/panels)", () => {
    // The first deploy declared `panels` only in the CREATE TABLE above, so an
    // existing 1p.db never had it and every panels call failed with
    // "no such column: panels" (mai, 2026-10-13). This is the upgrade path.
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    db.exec("ALTER TABLE session_index DROP COLUMN panels");
    db.prepare("INSERT INTO session_index (sessionKey, createdAt, updatedAt, currentPreview) VALUES (?, ?, ?, ?)").run(
      "agent:main:aa:one",
      "2026-10-13T00:00:00.000Z",
      "2026-10-13T00:00:00.000Z",
      JSON.stringify({ kind: "url", url: "https://example.test/", mode: "wide" }),
    );

    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(session_index)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "panels", type: "TEXT", notnull: 0 })]),
    );
    expect(db.prepare("SELECT panels, currentPreview FROM session_index").get()).toEqual({
      panels: null,
      currentPreview: JSON.stringify({ kind: "url", url: "https://example.test/", mode: "wide" }),
    });
    db.close();
  });

  it("stores several browser profiles per Project with one default", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    const now = "2026-07-23T10:00:00.000Z";

    db.prepare(
      `INSERT INTO project_browser_profiles
         (project_id, profile_name, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(DEFAULT_PROJECT_ID, "first", 1, now, now);
    db.prepare(
      `INSERT INTO project_browser_profiles
         (project_id, profile_name, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(DEFAULT_PROJECT_ID, "second", 0, now, now);

    expect(() =>
      db
        .prepare(
          `INSERT INTO project_browser_profiles
             (project_id, profile_name, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(DEFAULT_PROJECT_ID, "third", 1, now, now),
    ).toThrow();
    db.close();
  });

  it("renames legacy Player One browser profile bindings to Player One", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    const now = "2026-07-23T10:00:00.000Z";
    db.prepare(
      `INSERT INTO project_browser_profiles
         (project_id, profile_name, is_default, created_at, updated_at)
       VALUES (?, 'openclaw', 1, ?, ?)`,
    ).run(DEFAULT_PROJECT_ID, now, now);
    db.prepare("UPDATE player_one_meta SET value = '27' WHERE key = 'schema_version'").run();

    migratePlayerOneDb(db);

    expect(
      db
        .prepare(
          `SELECT profile_name, is_default
             FROM project_browser_profiles
            WHERE project_id = ?`,
        )
        .all(DEFAULT_PROJECT_ID),
    ).toEqual([{ profile_name: "easy", is_default: 1 }]);
    db.close();
  });

  it("repairs and enforces Default Project for reserved Engram sessions", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    const engramKey = "agent:ENGRAM:sleep:legal-memory:run-1";

    migratePlayerOneDb(db);
    db.prepare(
      `INSERT INTO projects (id, name, created_at, updated_at)
       VALUES ('other-project', 'Other', '2026-01-01', '2026-01-01')`,
    ).run();
    expect(() =>
      db
        .prepare("INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)")
        .run(engramKey, "other-project", "2026-01-01"),
    ).toThrow("engram_session_project_immutable");

    db.prepare("INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)").run(
      engramKey,
      DEFAULT_PROJECT_ID,
      "2026-01-01",
    );
    db.prepare("INSERT INTO session_index (sessionKey, createdAt, updatedAt) VALUES (?, ?, ?)").run(
      engramKey,
      "2026-01-01",
      "2026-01-01",
    );
    expect(() =>
      db.prepare("UPDATE session_projects SET project_id = ? WHERE session_key = ?").run("other-project", engramKey),
    ).toThrow("engram_session_project_immutable");

    db.exec(`
      DROP TRIGGER trg_session_projects_engram_default_insert;
      DROP TRIGGER trg_session_projects_engram_default_update;
    `);
    db.prepare("UPDATE session_projects SET project_id = ? WHERE session_key = ?").run("other-project", engramKey);
    expect(db.prepare("SELECT projectId FROM session_index WHERE sessionKey = ?").get(engramKey)).toEqual({
      projectId: "other-project",
    });

    migratePlayerOneDb(db);
    expect(db.prepare("SELECT project_id FROM session_projects WHERE session_key = ?").get(engramKey)).toEqual({
      project_id: DEFAULT_PROJECT_ID,
    });
    expect(db.prepare("SELECT projectId FROM session_index WHERE sessionKey = ?").get(engramKey)).toEqual({
      projectId: DEFAULT_PROJECT_ID,
    });
    db.close();
  });

  it("creates the runtime-owned Engram coordinator state", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name LIKE 'engram_%'
          ORDER BY name`,
      )
      .all();
    expect(tables).toEqual([
      { name: "engram_coordinator_settings" },
      { name: "engram_memory_settings" },
      { name: "engram_queue" },
      { name: "engram_run_history_daily" },
      { name: "engram_runs" },
    ]);
    expect(db.prepare("SELECT * FROM engram_coordinator_settings").get()).toEqual(
      expect.objectContaining({
        id: 1,
        enabled: 1,
        max_concurrent: 2,
        scan_interval_seconds: 60,
        min_start_interval_minutes: 60,
        health_check_interval_minutes: 10,
        health_reply_minutes: 5,
        cooldown_until: null,
        consecutive_failures: 0,
        circuit_disabled_at: null,
      }),
    );
    const coordinatorColumns = db.prepare("PRAGMA table_info(engram_coordinator_settings)").all() as Array<{
      name: string;
    }>;
    expect(coordinatorColumns.map((column) => column.name)).not.toContain("run_timeout_minutes");
    expect(
      (db.prepare("PRAGMA table_info(engram_memory_settings)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    ).toEqual(
      expect.arrayContaining([
        "discovered_at",
        "fault_scope",
        "fault_permanence",
        "fault_category",
        "fault_code",
        "cooldown_until",
        "park_signature",
        "parked_at",
        "consecutive_parks",
        "successful_runs_since_cleanup",
        "last_cleanup_attempt_at",
        "last_cleanup_completed_at",
        "initial_cleanup_pending",
        "baseline_maintenance_version",
        "baseline_checked_version",
        "baseline_memory_id",
        "baseline_binding_version",
        "baseline_root_fingerprint",
        "baseline_checked_at",
        "baseline_next_check_at",
        "baseline_status",
        "baseline_code",
        "baseline_reason",
      ]),
    );
    expect(
      (db.prepare("PRAGMA table_info(engram_queue)").all() as Array<{ name: string }>).map((column) => column.name),
    ).toEqual(
      expect.arrayContaining([
        "last_checkpoint_at",
        "next_health_check_at",
        "health_check_deadline",
        "target_binding_json",
      ]),
    );
    expect(
      (db.prepare("PRAGMA table_info(engram_runs)").all() as Array<{ name: string }>).map((column) => column.name),
    ).toEqual(
      expect.arrayContaining([
        "target_binding_json",
        "failure_scope",
        "failure_permanence",
        "failure_category",
        "failure_code",
        "inbox_items_admitted_json",
        "inbox_items_cleared_json",
        "inbox_items_remaining_json",
        "organize_once_items_admitted_json",
        "organize_once_items_cleared_json",
        "cleanup_pending_before",
        "cleanup_pending_after",
        "cleanup_completed",
        "history_aggregated",
      ]),
    );
    expect(
      db
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'index' AND name IN ('idx_engram_queue_session', 'idx_engram_runs_queue')
            ORDER BY name`,
        )
        .all(),
    ).toEqual([{ name: "idx_engram_queue_session" }, { name: "idx_engram_runs_queue" }]);
    db.prepare(
      `INSERT INTO engram_memory_settings (slug, migrated_at, updated_at)
       VALUES ('new-defaults', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z')`,
    ).run();
    expect(
      db
        .prepare(
          `SELECT threshold_files, threshold_minutes
             FROM engram_memory_settings WHERE slug = 'new-defaults'`,
        )
        .get(),
    ).toEqual({ threshold_files: 15, threshold_minutes: 2_880 });
    db.close();
  });

  it("adds Engram failure classification columns without changing legacy fault state", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE engram_memory_settings (
        slug              TEXT PRIMARY KEY,
        title             TEXT,
        sleep_enabled     INTEGER NOT NULL DEFAULT 1,
        threshold_files   INTEGER NOT NULL DEFAULT 10,
        threshold_minutes INTEGER NOT NULL DEFAULT 60,
        discovered_at     TEXT,
        last_sleep_at     TEXT,
        last_started_at   TEXT,
        fault_at          TEXT,
        fault_reason      TEXT,
        successful_runs_since_cleanup INTEGER NOT NULL DEFAULT 0,
        last_cleanup_attempt_at TEXT,
        last_cleanup_completed_at TEXT,
        migrated_at       TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE TABLE engram_runs (
        id             TEXT PRIMARY KEY,
        queue_id       TEXT,
        slug           TEXT NOT NULL,
        trigger_kind   TEXT NOT NULL,
        reason         TEXT NOT NULL,
        status         TEXT NOT NULL,
        queued_at      INTEGER NOT NULL,
        started_at     INTEGER NOT NULL,
        finished_at    INTEGER,
        session_key    TEXT NOT NULL,
        agent_run_id   TEXT,
        pending_before INTEGER NOT NULL DEFAULT 0,
        pending_after  INTEGER,
        summary_json   TEXT,
        error          TEXT,
        cleanup_completed INTEGER
      );
      INSERT INTO engram_memory_settings
        (slug, title, sleep_enabled, threshold_files, threshold_minutes, fault_at, fault_reason,
         last_cleanup_completed_at, migrated_at, updated_at)
      VALUES
        ('legacy-memory', 'Legacy memory', 0, 12, 90, '2026-07-20T12:00:00.000Z', 'legacy fault', NULL, '2026-07-20T10:00:00.000Z', '2026-07-20T12:00:00.000Z'),
        ('cleaned-memory', 'Cleaned memory', 1, 10, 60, NULL, NULL, '2026-07-19T10:00:00.000Z', '2026-07-20T10:00:00.000Z', '2026-07-20T12:00:00.000Z'),
        ('attested-memory', 'Attested memory', 1, 10, 60, NULL, NULL, NULL, '2026-07-20T10:00:00.000Z', '2026-07-20T12:00:00.000Z'),
        ('faulted-attestation', 'Faulted attestation', 1, 10, 60, NULL, NULL, NULL, '2026-07-20T10:00:00.000Z', '2026-07-20T12:00:00.000Z');
      INSERT INTO engram_runs
        (id, queue_id, slug, trigger_kind, reason, status, queued_at, started_at, finished_at,
         session_key, agent_run_id, pending_before, pending_after, error, cleanup_completed)
      VALUES
        ('legacy-run', 'legacy-queue', 'legacy-memory', 'automatic', 'files', 'failed', 10, 20, 30, 'agent:engram:sleep:legacy', 'agent-run:legacy', 2, 2, 'legacy fault', NULL),
        ('attested-run', 'attested-queue', 'attested-memory', 'automatic', 'zone', 'completed', 10, 20, 30, 'agent:engram:sleep:attested', 'agent-run:attested', 1, 0, NULL, 1),
        ('faulted-attestation-run', 'faulted-attestation-queue', 'faulted-attestation', 'automatic', 'zone', 'faulted', 10, 20, 30, 'agent:engram:sleep:faulted-attestation', 'agent-run:faulted-attestation', 1, 1, 'faulted', 1);
    `);

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    expect(
      db
        .prepare(
          `SELECT slug, sleep_enabled, fault_reason, fault_scope, fault_permanence, fault_category, fault_code,
                  cooldown_until, park_signature, parked_at, consecutive_parks,
                  successful_runs_since_cleanup, last_cleanup_attempt_at, last_cleanup_completed_at,
                  initial_cleanup_pending
             FROM engram_memory_settings WHERE slug = 'legacy-memory'`,
        )
        .get(),
    ).toEqual({
      slug: "legacy-memory",
      sleep_enabled: 0,
      fault_reason: "legacy fault",
      fault_scope: null,
      fault_permanence: null,
      fault_category: null,
      fault_code: null,
      cooldown_until: null,
      park_signature: null,
      parked_at: null,
      consecutive_parks: 0,
      successful_runs_since_cleanup: 0,
      last_cleanup_attempt_at: null,
      last_cleanup_completed_at: null,
      initial_cleanup_pending: 1,
    });
    expect(
      db
        .prepare(
          `SELECT slug, initial_cleanup_pending
             FROM engram_memory_settings
            WHERE slug IN ('cleaned-memory', 'attested-memory', 'faulted-attestation')
            ORDER BY slug`,
        )
        .all(),
    ).toEqual([
      { slug: "attested-memory", initial_cleanup_pending: 0 },
      { slug: "cleaned-memory", initial_cleanup_pending: 0 },
      { slug: "faulted-attestation", initial_cleanup_pending: 1 },
    ]);
    expect(
      db
        .prepare(
          `SELECT id, status, error, failure_scope, failure_permanence, failure_category, failure_code,
                  inbox_items_admitted_json, inbox_items_cleared_json,
                  inbox_items_remaining_json,
                  organize_once_items_admitted_json, organize_once_items_cleared_json,
                  cleanup_pending_before, cleanup_pending_after, cleanup_completed,
                  history_aggregated
             FROM engram_runs WHERE id = 'legacy-run'`,
        )
        .get(),
    ).toEqual({
      id: "legacy-run",
      status: "failed",
      error: "legacy fault",
      failure_scope: null,
      failure_permanence: null,
      failure_category: null,
      failure_code: null,
      inbox_items_admitted_json: "[]",
      inbox_items_cleared_json: null,
      inbox_items_remaining_json: null,
      organize_once_items_admitted_json: "[]",
      organize_once_items_cleared_json: null,
      cleanup_pending_before: 0,
      cleanup_pending_after: null,
      cleanup_completed: null,
      history_aggregated: 1,
    });
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    db.close();
  });

  it("backfills terminal Engram history conservatively and caps each Memory Space", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    const dayMs = 24 * 60 * 60 * 1000;
    const firstDay = Date.parse("2026-01-01T12:00:00.000Z");

    migratePlayerOneDb(db);
    const insert = db.prepare(
      `INSERT INTO engram_runs
        (id, slug, trigger_kind, reason, status, queued_at, started_at, finished_at,
         session_key, pending_before, pending_after, inbox_items_admitted_json,
         inbox_items_cleared_json, history_aggregated)
       VALUES (?, 'history-space', 'automatic', 'files', 'completed', ?, ?, ?, ?, 2, 1, ?, ?, 0)`,
    );
    for (let index = 0; index < 202; index += 1) {
      const startedAt = firstDay + index * dayMs;
      insert.run(
        `terminal-${index}`,
        startedAt - 1_000,
        startedAt,
        startedAt + 30_000,
        `agent:engram:sleep:history-space:${index}`,
        JSON.stringify([`admitted-${index}.md`, `remaining-${index}.md`]),
        JSON.stringify([`admitted-${index}.md`]),
      );
    }
    db.prepare(
      `INSERT INTO engram_runs
        (id, slug, trigger_kind, reason, status, queued_at, started_at, session_key)
       VALUES ('active-run', 'history-space', 'automatic', 'files', 'running', ?, ?, 'agent:engram:sleep:history-space:active')`,
    ).run(firstDay + 203 * dayMs, firstDay + 203 * dayMs);
    db.prepare(
      `INSERT INTO engram_runs
        (id, slug, trigger_kind, reason, status, queued_at, started_at, finished_at, session_key)
       VALUES ('invalid-time-run', 'invalid-history-space', 'automatic', 'files', 'failed', 1, 1, ?,
               'agent:engram:sleep:invalid-history-space:invalid-time')`,
    ).run(9_000_000_000_000_000);

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    expect(db.prepare("SELECT COUNT(*) AS count FROM engram_runs WHERE slug = 'history-space'").get()).toEqual({
      count: 201,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM engram_runs WHERE slug = 'history-space' AND status <> 'running' AND history_aggregated = 1",
        )
        .get(),
    ).toEqual({ count: 200 });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM engram_run_history_daily WHERE slug = 'history-space'").get(),
    ).toEqual({ count: 200 });
    expect(
      db
        .prepare(
          `SELECT day, run_count, inbox_items_admitted, inbox_items_cleared,
                  total_duration_ms, max_duration_ms, completed_runs, latest_finished_at
             FROM engram_run_history_daily
            WHERE slug = 'history-space'
            ORDER BY day ASC
            LIMIT 1`,
        )
        .get(),
    ).toEqual({
      day: new Date(firstDay + 2 * dayMs).toISOString().slice(0, 10),
      run_count: 1,
      inbox_items_admitted: 2,
      inbox_items_cleared: 1,
      total_duration_ms: 30_000,
      max_duration_ms: 30_000,
      completed_runs: 1,
      latest_finished_at: firstDay + 2 * dayMs + 30_000,
    });
    expect(db.prepare("SELECT status FROM engram_runs WHERE id = 'active-run'").get()).toEqual({
      status: "running",
    });
    expect(db.prepare("SELECT history_aggregated FROM engram_runs WHERE id = 'invalid-time-run'").get()).toEqual({
      history_aggregated: 0,
    });
    db.close();
  });

  it("creates the durable per-session input queue and compact receipts", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name LIKE 'session_input_%'
          ORDER BY name`,
      )
      .all();
    expect(tables).toEqual([{ name: "session_input_queue" }, { name: "session_input_receipts" }]);
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media_audio_transcript_checkpoints'")
        .get(),
    ).toEqual({ name: "media_audio_transcript_checkpoints" });
    expect(db.prepare("PRAGMA table_info(session_input_queue)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "session_key", notnull: 1 }),
        expect.objectContaining({ name: "payload_json", notnull: 1 }),
        expect.objectContaining({ name: "lease_expires_at" }),
        expect.objectContaining({ name: "attempts", dflt_value: "0" }),
      ]),
    );
    db.close();
  });

  it("creates runtime-owned OAuth intents without secret-bearing columns", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const columns = db.prepare("PRAGMA table_info(connection_oauth_intents)").all() as Array<{
      name: string;
    }>;
    expect(columns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "adapter" }),
        expect.objectContaining({ name: "session_key" }),
        expect.objectContaining({ name: "credential_item_id" }),
        expect.objectContaining({ name: "options_json" }),
        expect.objectContaining({ name: "expires_at" }),
      ]),
    );
    expect(columns.map((column) => column.name)).not.toEqual(
      expect.arrayContaining(["code", "access_token", "refresh_token", "client_secret"]),
    );
    db.close();
  });

  it("creates the gateway chat catalogue and immutable generic Trash authority", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name IN ('session_index', 'trash_index', 'chats', 'trash_items')
          ORDER BY name`,
      )
      .all();
    expect(tables).toEqual([{ name: "session_index" }, { name: "trash_index" }]);
    expect(db.prepare("PRAGMA table_info(session_index)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "sessionId" }),
        expect.objectContaining({ name: "agentId" }),
        expect.objectContaining({ name: "projectId" }),
        expect.objectContaining({ name: "isArchived" }),
        expect.objectContaining({ name: "unreadAgentCount" }),
        expect.objectContaining({ name: "deletedAt" }),
      ]),
    );
    expect(db.prepare("PRAGMA table_info(trash_index)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "entityType" }),
        expect.objectContaining({ name: "projectId" }),
        expect.objectContaining({ name: "snapshotVersion" }),
        expect.objectContaining({ name: "snapshotJson" }),
      ]),
    );
    const indexes = db
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'index' AND (
            name LIKE 'idx_session_index_%' OR name LIKE 'idx_trash_index_%'
          )
          ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(indexes.map((index) => index.name)).toEqual([
      "idx_session_index_agent_recency",
      "idx_session_index_agent_session_id",
      "idx_session_index_agent_updated_recency",
      "idx_session_index_global_recency",
      "idx_session_index_helpers_recency",
      "idx_session_index_kind_recency",
      "idx_session_index_leads_recency",
      "idx_session_index_pinned_recency",
      "idx_session_index_project_recency",
      "idx_session_index_root_depth_recency",
      "idx_session_index_unread_recency",
      "idx_session_index_updated_recency",
      "idx_trash_index_type_date_key",
      "idx_trash_index_type_parent",
      "idx_trash_index_type_project_date_key",
    ]);
    expect(
      db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_session_index_unread_recency'")
        .get(),
    ).toEqual(expect.objectContaining({ sql: expect.stringContaining("unreadAgentCount > 0") }));
    expect(
      db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_session_index_pinned_recency'")
        .get(),
    ).toEqual(expect.objectContaining({ sql: expect.stringContaining("isPinned = 1") }));
    db.close();
  });

  it("adds a nullable opaque default Workspace reference to existing projects", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects (id, name, created_at, updated_at)
      VALUES ('legacy', 'Legacy', '2026-01-01', '2026-01-01');
    `);

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    expect(db.prepare("PRAGMA table_info(projects)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "default_workspace_id",
          type: "TEXT",
          notnull: 0,
          dflt_value: null,
        }),
      ]),
    );
    expect(db.prepare("SELECT default_workspace_id FROM projects WHERE id = 'legacy'").get()).toEqual({
      default_workspace_id: null,
    });
    expect(
      (db.prepare("PRAGMA foreign_key_list(projects)").all() as Array<{ from: string }>).some(
        (foreignKey) => foreignKey.from === "default_workspace_id",
      ),
    ).toBe(false);
    db.prepare("UPDATE projects SET default_workspace_id = ? WHERE id = 'legacy'").run("opaque-plugin-workspace-id");
    expect(db.prepare("SELECT default_workspace_id FROM projects WHERE id = 'legacy'").get()).toEqual({
      default_workspace_id: "opaque-plugin-workspace-id",
    });
    db.close();
  });

  it("seeds general once as a removable member of every existing project", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");

    migratePlayerOneDb(db);
    db.prepare(
      `INSERT INTO projects (id, name, created_at, updated_at)
       VALUES ('existing-project', 'Existing', '2026-01-01', '2026-01-01')`,
    ).run();
    db.prepare("UPDATE player_one_meta SET value = '12' WHERE key = 'schema_version'").run();

    migratePlayerOneDb(db);
    expect(
      db
        .prepare(
          `SELECT project_id FROM project_links
            WHERE entity_type = 'agent' AND entity_id = 'general'
            ORDER BY project_id`,
        )
        .all(),
    ).toEqual([{ project_id: DEFAULT_PROJECT_ID }, { project_id: "existing-project" }]);

    db.prepare(
      `DELETE FROM project_links
        WHERE project_id = 'existing-project'
          AND entity_type = 'agent'
          AND entity_id = 'general'`,
    ).run();
    migratePlayerOneDb(db);
    expect(
      db
        .prepare(
          `SELECT 1 FROM project_links
            WHERE project_id = 'existing-project'
              AND entity_type = 'agent'
              AND entity_id = 'general'`,
        )
        .get(),
    ).toBeUndefined();
    db.close();
  });

  it("adds default-use project access and first-class global resource links", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_links (
        project_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, entity_type, entity_id)
      );
      INSERT INTO projects (id, name, created_at, updated_at)
      VALUES ('legacy', 'Legacy', '2026-01-01', '2026-01-01');
      INSERT INTO project_links (project_id, entity_type, entity_id, created_at)
      VALUES ('legacy', 'memory', 'memory-one', '2026-01-01');
    `);

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    expect(
      db.prepare("SELECT access FROM project_links WHERE project_id = 'legacy' AND entity_id = 'memory-one'").get(),
    ).toEqual({ access: "use" });
    expect(db.prepare("PRAGMA table_info(global_links)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "entity_type" }),
        expect.objectContaining({ name: "entity_id" }),
        expect.objectContaining({ name: "access", dflt_value: "'use'" }),
      ]),
    );
    db.prepare(
      `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
       VALUES ('memory', 'memory-one', 'manage', '2026-01-01', '2026-01-01')`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
       VALUES ('job', 'job-one', 'use', '2026-01-01', '2026-01-01')`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
       VALUES ('memory', 'memory-two', 'owner', '2026-01-01', '2026-01-01')`,
        )
        .run(),
    ).toThrow();
    db.close();
  });

  it("removes stale Global rows for unsupported resource categories", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE global_links (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        access TEXT NOT NULL DEFAULT 'use',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id)
      );
      INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
      VALUES ('job', 'stale-job', 'use', '2026-01-01', '2026-01-01'),
             ('memory', 'shared-memory', 'use', '2026-01-01', '2026-01-01');
    `);

    migratePlayerOneDb(db);

    expect(db.prepare("SELECT entity_type, entity_id FROM global_links ORDER BY entity_type, entity_id").all()).toEqual(
      [{ entity_type: "memory", entity_id: "shared-memory" }],
    );
    db.close();
  });

  it("creates the Fold-source authority with direct project links and cascading deletes", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('fold_sources', 'project_fold_sources') ORDER BY name",
      )
      .all();
    expect(tables).toEqual([{ name: "fold_sources" }, { name: "project_fold_sources" }]);

    const sourceColumns = db.prepare("PRAGMA table_info(fold_sources)").all() as Array<{
      name: string;
    }>;
    expect(sourceColumns.map((column) => column.name)).toEqual([
      "id",
      "name",
      "description",
      "config_json",
      "created_at",
      "updated_at",
      "endpoint_url",
      "fold_project_id",
      "is_manual",
      "availability",
      "availability_checked_at",
      "availability_reason",
    ]);

    const linkColumns = db.prepare("PRAGMA table_info(project_fold_sources)").all() as Array<{
      name: string;
    }>;
    expect(linkColumns.map((column) => column.name)).toEqual(["project_id", "source_id", "priority", "created_at"]);

    expect(db.prepare("PRAGMA foreign_key_list(project_fold_sources)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "fold_sources",
          from: "source_id",
          to: "id",
          on_delete: "CASCADE",
        }),
        expect.objectContaining({
          table: "projects",
          from: "project_id",
          to: "id",
          on_delete: "CASCADE",
        }),
      ]),
    );
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_project_fold_sources_project_priority'",
        )
        .get(),
    ).toEqual({ name: "idx_project_fold_sources_project_priority" });
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_fold_sources_endpoint_project'")
        .get(),
    ).toEqual({ name: "idx_fold_sources_endpoint_project" });

    db.prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
      "project-one",
      "Project one",
      "2026-01-01",
      "2026-01-01",
    );

    db.prepare(
      `INSERT INTO fold_sources
         (id, name, description, config_json, created_at, updated_at)
       VALUES (?, ?, NULL, '{}', ?, ?)`,
    ).run("fold:one", "One", "2026-01-01", "2026-01-01");
    db.prepare(
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, 1, ?)`,
    ).run("project-one", "fold:one", "2026-01-01");
    db.prepare("DELETE FROM fold_sources WHERE id = ?").run("fold:one");
    expect(db.prepare("SELECT COUNT(*) AS count FROM project_fold_sources").get()).toEqual({
      count: 0,
    });

    db.prepare(
      `INSERT INTO fold_sources
         (id, name, description, config_json, created_at, updated_at)
       VALUES (?, ?, NULL, '{}', ?, ?)`,
    ).run("fold:two", "Two", "2026-01-01", "2026-01-01");
    db.prepare(
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, 1, ?)`,
    ).run("project-one", "fold:two", "2026-01-01");
    db.prepare("DELETE FROM projects WHERE id = ?").run("project-one");
    expect(db.prepare("SELECT COUNT(*) AS count FROM project_fold_sources").get()).toEqual({
      count: 0,
    });

    db.close();
  });

  it("backfills Fold identities and reconciles duplicate endpoint/project rows without losing links", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE player_one_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE fold_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_fold_sources (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES fold_sources(id) ON DELETE CASCADE,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, source_id)
      );
      INSERT INTO projects (id, name, description, created_at, updated_at)
      VALUES ('p1', 'One', NULL, '2026-01-01', '2026-01-01'),
             ('p2', 'Two', NULL, '2026-01-01', '2026-01-01');
      INSERT INTO fold_sources (id, name, description, config_json, created_at, updated_at)
      VALUES (
        'fold:old',
        'Old slug',
        NULL,
        '{"url":"https://FOLD.example.test/","projectId":"AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA","slug":"old"}',
        '2026-01-01',
        '2026-01-02'
      ), (
        'fold:new',
        'New slug',
        NULL,
        '{"url":"https://fold.example.test","projectId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","slug":"new"}',
        '2026-01-01',
        '2026-01-03'
      );
      INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
      VALUES ('p1', 'fold:old', 4, '2026-02-01'),
             ('p1', 'fold:new', 7, '2026-03-01'),
             ('p2', 'fold:new', 3, '2026-04-01');
    `);

    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    expect(
      db
        .prepare(
          `SELECT id, endpoint_url, fold_project_id, is_manual
         FROM fold_sources`,
        )
        .all(),
    ).toEqual([
      {
        id: "fold:new",
        endpoint_url: "https://fold.example.test",
        fold_project_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        is_manual: 1,
      },
    ]);
    expect(
      db
        .prepare(
          `SELECT project_id, source_id, priority, created_at
         FROM project_fold_sources
        ORDER BY project_id`,
        )
        .all(),
    ).toEqual([
      { project_id: "p1", source_id: "fold:new", priority: 7, created_at: "2026-02-01" },
      { project_id: "p2", source_id: "fold:new", priority: 3, created_at: "2026-04-01" },
    ]);
    expect(() =>
      db
        .prepare(
          `INSERT INTO fold_sources
         (id, name, config_json, created_at, updated_at, endpoint_url, fold_project_id)
       VALUES ('duplicate', 'Duplicate', '{}', '2026-01-01', '2026-01-01', ?, ?)`,
        )
        .run("https://fold.example.test", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
    ).toThrow();
    expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
    });
    db.close();
  });

  it("adds history metadata columns to an existing chat-history cache", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE chat_history_index (
        sessionId TEXT PRIMARY KEY,
        transcriptPath TEXT NOT NULL,
        schemaVersion INTEGER NOT NULL,
        lineage TEXT,
        fileSize INTEGER NOT NULL,
        mtimeMs REAL NOT NULL,
        mtimeNs TEXT,
        ctimeNs TEXT,
        birthtimeNs TEXT,
        fileDev TEXT,
        fileIno TEXT,
        prefixDigest TEXT,
        tailChecksum TEXT,
        itemCount INTEGER NOT NULL DEFAULT 0,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE chat_history_offsets (
        sessionId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        byteStart INTEGER NOT NULL,
        byteLen INTEGER NOT NULL,
        kind TEXT NOT NULL,
        role TEXT,
        timestampMs INTEGER,
        PRIMARY KEY (sessionId, seq)
      );
    `);

    migratePlayerOneDb(db);

    const headerColumns = db.prepare("PRAGMA table_info(chat_history_index)").all() as Array<{
      name: string;
    }>;
    const offsetColumns = db.prepare("PRAGMA table_info(chat_history_offsets)").all() as Array<{
      name: string;
    }>;
    expect(headerColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "playerOneSessionVersion",
        "usageEpoch",
        "usageInput",
        "usageOutput",
        "usageCacheRead",
        "usageCacheWrite",
      ]),
    );
    expect(offsetColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "usageEpoch",
        "usageInput",
        "usageOutput",
        "usageCacheRead",
        "usageCacheWrite",
        "toolCallId",
        "toolName",
        "toolResultIsError",
        "entryId",
        "turnNo",
      ]),
    );
    db.close();
  });

  it("migrates the temporary project icon column into the avatar reference", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        icon TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects (id, name, icon, created_at, updated_at)
      VALUES ('legacy', 'Legacy', 'brain', '2026-01-01', '2026-01-01');
    `);

    migratePlayerOneDb(db);

    expect(db.prepare("SELECT avatar_kind, avatar_value, is_pinned FROM projects WHERE id = 'legacy'").get()).toEqual({
      avatar_kind: "icon",
      avatar_value: "lucide:brain",
      is_pinned: 0,
    });
    db.close();
  });

  it("repairs legacy multi-project jobs and scheduled tasks before enforcing uniqueness", () => {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_links (
        project_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, entity_type, entity_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
    `);
    const insertProject = db.prepare("INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)");
    insertProject.run(DEFAULT_PROJECT_ID, "Default", "2026-01-01", "2026-01-01");
    insertProject.run("one", "One", "2026-01-01", "2026-01-01");
    insertProject.run("two", "Two", "2026-01-01", "2026-01-01");
    const insertLink = db.prepare(
      "INSERT INTO project_links (project_id, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)",
    );
    insertLink.run(DEFAULT_PROJECT_ID, "job", "job-1", "2026-03-01");
    insertLink.run("one", "job", "job-1", "2026-01-01");
    insertLink.run("one", "scheduled_task", "task-1", "2026-01-01");
    insertLink.run("two", "scheduled_task", "task-1", "2026-02-01");
    insertLink.run("one", "workspace", "workspace-1", "2026-01-01");
    insertLink.run("two", "workspace", "workspace-1", "2026-02-01");

    migratePlayerOneDb(db);

    const projectColumns = db.prepare("PRAGMA table_info(projects)").all() as Array<{
      name: string;
    }>;
    expect(projectColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["avatar_kind", "avatar_value", "is_pinned"]),
    );

    expect(db.prepare("SELECT name FROM projects WHERE id = ?").get(DEFAULT_PROJECT_ID)).toEqual({
      name: DEFAULT_PROJECT_NAME,
    });

    expect(
      db.prepare("SELECT project_id FROM project_links WHERE entity_type = 'job' AND entity_id = 'job-1'").all(),
    ).toEqual([{ project_id: "one" }]);
    expect(
      db
        .prepare("SELECT project_id FROM project_links WHERE entity_type = 'scheduled_task' AND entity_id = 'task-1'")
        .all(),
    ).toEqual([{ project_id: "two" }]);
    expect(
      db
        .prepare(
          "SELECT project_id FROM project_links WHERE entity_type = 'workspace' AND entity_id = 'workspace-1' ORDER BY project_id",
        )
        .all(),
    ).toEqual([{ project_id: "one" }, { project_id: "two" }]);
    expect(() => insertLink.run("two", "job", "job-1", "2026-04-01")).toThrow(/UNIQUE constraint failed/);
    db.close();
  });
});
