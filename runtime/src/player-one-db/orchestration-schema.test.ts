/**
 * The orchestration store's one migrator: the DDL it runs at open.
 *
 * Characterisation for the chunk 02 move. A fresh file gets every table; a
 * second open changes no schema object; a store from before the added columns
 * gains them and the backfills those columns need; the open-time repairs run
 * every time; the default tag layout is seeded once and never resurrected.
 *
 * The upgrade fixture models a store from a release the whole fleet has
 * passed, not the first schema ever: several statements in the first DDL
 * block name columns that later `ALTER TABLE`s add (contacts.listId,
 * trash_index.parentKey), so a store older than those columns has not opened
 * since 2026-05. The gaps below are the ones the migrator is written to fill.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REQUIRED_SYSTEM_AGENT_IDS, SYSTEM_AGENT_TAG } from "../agents/policy/system-agents.js";
import {
  ensureOrchestrationSchema,
  MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES,
  MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES,
  migrateAddColumnChecked,
} from "./orchestration-schema.js";
import { closeOrchestrationDb, getOrchestrationDb, setOrchestrationDbPathForTests } from "./orchestration-store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync: Sqlite } = require("node:sqlite") as typeof import("node:sqlite");

/** Every table the migrator creates, sorted. A table added anywhere else fails this. */
export const ORCHESTRATION_TABLES = [
  "activities",
  "agent_tags",
  "applied_updates",
  "backup_audit",
  "backup_export_notes",
  "backup_export_parts",
  "backup_exports",
  "backup_imports",
  "backup_moves",
  "backup_prepared_sets",
  "backup_pulls",
  "contact_active_modes",
  "contact_channels",
  "contact_handles",
  "contact_lists",
  "contact_modes",
  "contact_trust",
  "contacts",
  "domain_events",
  "dynamic_tool_invocations",
  "flow_builds",
  "flow_compile_dispatches",
  "flow_conversation_locks",
  "flow_dispatch_permits",
  "flow_events",
  "flow_provider_events",
  "flow_provider_runs",
  "flow_provider_state",
  "flow_providers",
  "flow_readiness_reports",
  "flow_run_state",
  "flow_run_waits",
  "flow_runs",
  "flow_semantic_lint_results",
  "flow_trigger_state",
  "job_tombstones",
  "job_worker_runs",
  "jobs",
  "memory_systems",
  "messages",
  "meta",
  "oauth_sessions",
  "operator_channel_routing",
  "operator_request_cards",
  "operator_request_deliveries",
  "operator_request_tags",
  "operator_requests",
  "pending_asks",
  "runs",
  "sandbox_workspace_shares",
  "session_nudge_state",
  "subscription_registrations",
  "sync_baselines",
  "sync_operations",
  "tag_order",
  "task_sessions",
  "tasks",
  "webhook_endpoints",
  "webhook_registrations",
  "workspace_mount_points",
  "workspace_remotes",
  "workspaces",
];

let dir: string;
let dbFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "player-one-orchestration-schema-"));
  dbFile = join(dir, "orchestration.db");
  setOrchestrationDbPathForTests(dbFile);
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function tableNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name")
      .all() as { name: string }[]
  ).map((row) => row.name);
}

function schemaObjects(db: DatabaseSync): unknown[] {
  return db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_' ORDER BY type, name",
    )
    .all();
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
}

function hasIndex(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name));
}

function reopen(): DatabaseSync {
  closeOrchestrationDb();
  return getOrchestrationDb();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("orchestration schema: a fresh store", () => {
  it("creates every table of the orchestration store, and only those", () => {
    expect(tableNames(getOrchestrationDb())).toEqual(ORCHESTRATION_TABLES);
  });

  it("is idempotent: a second open changes no schema object", () => {
    const before = schemaObjects(getOrchestrationDb());
    expect(before.length).toBeGreaterThan(ORCHESTRATION_TABLES.length);
    expect(schemaObjects(reopen())).toEqual(before);
  });

  it("gives contacts every column added after the first schema, the picture, who filed it, the description line, the merge pointer, the operator card's notes and time zone, when the contact was last heard from, the operator card's language, its team message display, and an agent card's emoji last", () => {
    expect(columns(getOrchestrationDb(), "contacts")).toEqual([
      "id",
      "listId",
      "workspaceId",
      "displayName",
      "kind",
      "isPrimary",
      "metadata",
      "createdAt",
      "updatedAt",
      "tags",
      "isAgent",
      "handle",
      "avatarRef",
      "avatarSource",
      "description",
      "mergedInto",
      "agentNotes",
      "timezone",
      "lastSeenAt",
      "language",
      "teamChatDisplay",
      "emoji",
      "gravatar",
    ]);
    // Merges re-point by the pointer and a deletion takes its tombstones by it.
    expect(hasIndex(getOrchestrationDb(), "idx_contacts_merged_into")).toBe(true);
    // The "last seen" sort reads a list in that order.
    expect(hasIndex(getOrchestrationDb(), "idx_contacts_list_last_seen")).toBe(true);
  });

  it("stamps the flowdown schema version and seeds the main contact list", () => {
    const db = getOrchestrationDb();
    expect(db.prepare("SELECT value FROM meta WHERE key = 'flowdown_schema_version'").get()).toEqual({
      value: "1",
    });
    expect(db.prepare("SELECT id, name FROM contact_lists").all()).toEqual([{ id: "list_main", name: "Main" }]);
  });

  it("writes exactly the store's own meta keys, and none of the retired markers", () => {
    // json_imported, title_source_backfill_v1, title_provenance_placeholder_fix,
    // engram_quieter_schedule_v1 and sync_baselines_backfill_v1 were retired on
    // 2026-08-29 (fleet floor v0.3.171); a fresh store must not acquire them.
    const keys = (getOrchestrationDb().prepare("SELECT key FROM meta ORDER BY key").all() as { key: string }[]).map(
      (row) => row.key,
    );
    expect(keys).toEqual([
      "agent_tags_seeded",
      "built_in_away_mode_migrated",
      "flowdown_schema_version",
      "sleep_mode_urgent_no_ring_migrated",
      "store_version",
      "sync_baselines_authoritative",
    ]);
  });

  it("stamps which build first owned sync_baselines as the authority, with a commit", () => {
    const row = getOrchestrationDb()
      .prepare("SELECT value FROM meta WHERE key = 'sync_baselines_authoritative'")
      .get() as { value: string };
    const marker = JSON.parse(row.value) as { commit?: unknown; version?: unknown; at?: unknown };
    expect(typeof marker.commit).toBe("string");
    expect(String(marker.commit)).not.toBe("");
    expect(typeof marker.at).toBe("string");
  });

  it("gives a memory system the sleep schedule defaults when the writer omits them", () => {
    const db = getOrchestrationDb();
    db.prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at)
       VALUES ('m', '/w', '/w/m', '2026-08-28', '2026-08-28')`,
    ).run();
    expect(db.prepare("SELECT threshold_files, threshold_minutes FROM memory_systems WHERE slug = 'm'").get()).toEqual({
      threshold_files: MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES,
      threshold_minutes: MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES,
    });
  });

  it("fills a memory system's identity on insert when the writer omits it", () => {
    const db = getOrchestrationDb();
    db.prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at)
       VALUES ('m', '/w', '/w/m', '2026-08-28', '2026-08-28')`,
    ).run();
    const row = db.prepare("SELECT memory_id, binding_version FROM memory_systems").get() as {
      memory_id: string;
      binding_version: number;
    };
    expect(row.memory_id).toMatch(UUID_RE);
    expect(row.binding_version).toBe(1);
  });
});

describe("orchestration schema: upgrading an older store", () => {
  /** A store as a release before the columns below left it. */
  function writeOlderStore(): void {
    const db: DatabaseSync = new Sqlite(dbFile);
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sync_operations (
        id TEXT PRIMARY KEY, jobId TEXT NOT NULL, remoteId TEXT NOT NULL, direction TEXT NOT NULL,
        status TEXT NOT NULL, startedAt TEXT NOT NULL, completedAt TEXT, error TEXT
      );
      CREATE TABLE memory_systems (
        slug TEXT PRIMARY KEY, workspace_path TEXT NOT NULL, system_root TEXT NOT NULL,
        audience TEXT NOT NULL DEFAULT 'internal', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE flow_builds (
        id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, flowName TEXT NOT NULL, flowPath TEXT NOT NULL,
        artifact TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL, acceptedAt TEXT,
        acceptedRevision INTEGER
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, jobId TEXT NOT NULL, instruction TEXT NOT NULL, createdAt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', tasks TEXT NOT NULL DEFAULT '[]'
      );
    `);
    db.prepare(
      "INSERT INTO sync_operations (id, jobId, remoteId, direction, status, startedAt) VALUES ('op-1', 'job-1', 'r', 'bisync', 'done', '2026-08-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at) VALUES ('a', '/w', '/w/a', '2026-08-01', '2026-08-01'), ('b', '/w', '/w/b', '2026-08-01', '2026-08-01')",
    ).run();
    db.prepare(
      `INSERT INTO flow_builds (id, workspaceId, flowName, flowPath, artifact, status, createdAt, acceptedAt) VALUES
         ('b-old', 'ws', 'flow', 'flow.md', '{}', 'built', '2026-08-01T00:00:00.000Z', '2026-08-01T01:00:00.000Z'),
         ('b-new', 'ws', 'flow', 'flow.md', '{}', 'built', '2026-08-02T00:00:00.000Z', '2026-08-02T01:00:00.000Z')`,
    ).run();
    db.prepare(
      "INSERT INTO runs (id, jobId, instruction, createdAt) VALUES ('run-1', 'job-1', 'do', '2026-08-01')",
    ).run();
    db.close();
  }

  it("adds the missing columns and the indexes that could only follow them", () => {
    writeOlderStore();
    const db = getOrchestrationDb();

    expect(columns(db, "sync_operations")).toEqual(
      expect.arrayContaining(["mountId", "resync", "bytesTransferred", "rcloneJobId"]),
    );
    // Created after the column it indexes exists; in the first DDL block it
    // would abort every table defined below it on an older store.
    expect(hasIndex(db, "idx_sync_operations_mountId")).toBe(true);
    expect(columns(db, "runs")).toEqual(
      expect.arrayContaining(["dependsOn", "plan", "summary", "order", "coordinatorSessionKey"]),
    );
    expect(hasIndex(db, "idx_memory_systems_memory_id")).toBe(true);
    expect(tableNames(db)).toEqual(ORCHESTRATION_TABLES);
  });

  it("gives every pre-identity memory system a unique UUID and a first binding version", () => {
    writeOlderStore();
    const rows = getOrchestrationDb()
      .prepare("SELECT slug, memory_id, binding_version FROM memory_systems ORDER BY slug")
      .all() as { slug: string; memory_id: string; binding_version: number }[];
    expect(rows.map((r) => r.slug)).toEqual(["a", "b"]);
    for (const row of rows) {
      expect(row.memory_id).toMatch(UUID_RE);
      expect(row.binding_version).toBe(1);
    }
    expect(rows[0].memory_id).not.toBe(rows[1].memory_id);
    // Idempotent: a second open keeps the identities it minted.
    const again = reopen().prepare("SELECT memory_id FROM memory_systems ORDER BY slug").all() as {
      memory_id: string;
    }[];
    expect(again.map((r) => r.memory_id)).toEqual(rows.map((r) => r.memory_id));
  });

  it("numbers accepted builds by acceptance order, then records supersession at the next open", () => {
    writeOlderStore();
    let db = getOrchestrationDb();
    expect(columns(db, "flow_builds")).toEqual(
      expect.arrayContaining(["supersededAt", "supersededBy", "acceptedRevision", "shape"]),
    );
    // Revision numbers come from the backfill at the end of the migrator;
    // supersession is derived from them and is self-healing on every open,
    // so a store that arrives without revisions is fully repaired one open later.
    expect(db.prepare("SELECT id, acceptedRevision, supersededBy FROM flow_builds ORDER BY id").all()).toEqual([
      { id: "b-new", acceptedRevision: 2, supersededBy: null },
      { id: "b-old", acceptedRevision: 1, supersededBy: null },
    ]);

    db = reopen();
    expect(
      db.prepare("SELECT id, acceptedRevision, supersededBy, supersededAt FROM flow_builds ORDER BY id").all(),
    ).toEqual([
      { id: "b-new", acceptedRevision: 2, supersededBy: null, supersededAt: null },
      {
        id: "b-old",
        acceptedRevision: 1,
        supersededBy: "b-new",
        supersededAt: "2026-08-02T00:00:00.000Z",
      },
    ]);
  });

  it("gives the operator's questions a recommendation column, empty on the questions already asked", () => {
    const older: DatabaseSync = new Sqlite(dbFile);
    older.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL, context TEXT, source TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal', channels TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', answer TEXT, answeredAt TEXT, answeredVia TEXT, answeredFrom TEXT,
        createdAt TEXT NOT NULL, deadline TEXT, timedOutAt TEXT, cancelledAt TEXT, cancelReason TEXT,
        options TEXT, remindAt TEXT, escalatedAt TEXT
      );
      INSERT INTO operator_requests (id, token, question, source, createdAt)
        VALUES ('r-1', 'k-1', 'Ship it?', '{}', '2026-11-25T10:00:00.000Z');
    `);
    older.close();

    const db = getOrchestrationDb();
    expect(columns(db, "operator_requests")).toContain("recommendation");
    expect(db.prepare("SELECT question, recommendation FROM operator_requests").all()).toEqual([
      { question: "Ship it?", recommendation: null },
    ]);
  });

  it("proves a column it must have is there, tries once more, and stops with the reason when it is not", () => {
    const attempts: string[] = [];
    const locked = {
      exec: (sql: string) => {
        attempts.push(sql);
        throw new Error("database is locked");
      },
      prepare: () => ({ all: () => [{ name: "id" }] }),
    } as unknown as DatabaseSync;
    expect(() => migrateAddColumnChecked(locked, "operator_requests", "pretend", "INTEGER")).toThrow(
      "could not add operator_requests.pretend",
    );
    expect(attempts).toHaveLength(2);
    const added: string[] = [];
    let present = false;
    const second = {
      exec: (sql: string) => {
        added.push(sql);
        if (added.length === 1) {
          throw new Error("database is locked");
        }
        present = true;
      },
      prepare: () => ({ all: () => (present ? [{ name: "pretend" }] : [{ name: "id" }]) }),
    } as unknown as DatabaseSync;
    expect(() => migrateAddColumnChecked(second, "operator_requests", "pretend", "INTEGER")).not.toThrow();
    expect(added).toHaveLength(2);
  });

  // D-1127: a request a chat of a pretend project raised is stamped when it is made, and the operator's lists leave it out.
  it("gives the operator's requests a pretend column, empty on the requests already made", () => {
    const older: DatabaseSync = new Sqlite(dbFile);
    older.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL, context TEXT, source TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal', channels TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', answer TEXT, answeredAt TEXT, answeredVia TEXT, answeredFrom TEXT,
        createdAt TEXT NOT NULL, deadline TEXT, timedOutAt TEXT, cancelledAt TEXT, cancelReason TEXT,
        options TEXT, remindAt TEXT, escalatedAt TEXT, recommendation TEXT, explainRequestedAt TEXT
      );
      INSERT INTO operator_requests (id, token, question, source, createdAt)
        VALUES ('r-1', 'k-1', 'Ship it?', '{}', '2026-11-25T10:00:00.000Z');
    `);
    older.close();

    const db = getOrchestrationDb();
    expect(columns(db, "operator_requests")).toContain("pretend");
    expect(db.prepare("SELECT question, pretend FROM operator_requests").all()).toEqual([
      { question: "Ship it?", pretend: null },
    ]);
  });

  // Frank, 26 Nov 2026: "Explain more" on a question card, and the card says it was pressed.
  it("gives the operator's questions an explainRequestedAt column, empty on the questions already asked", () => {
    const older: DatabaseSync = new Sqlite(dbFile);
    older.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL, context TEXT, source TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal', channels TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', answer TEXT, answeredAt TEXT, answeredVia TEXT, answeredFrom TEXT,
        createdAt TEXT NOT NULL, deadline TEXT, timedOutAt TEXT, cancelledAt TEXT, cancelReason TEXT,
        options TEXT, remindAt TEXT, escalatedAt TEXT, recommendation TEXT
      );
      INSERT INTO operator_requests (id, token, question, source, createdAt)
        VALUES ('r-1', 'k-1', 'Ship it?', '{}', '2026-11-25T10:00:00.000Z');
    `);
    older.close();

    const db = getOrchestrationDb();
    expect(columns(db, "operator_requests")).toContain("explainRequestedAt");
    expect(db.prepare("SELECT question, explainRequestedAt FROM operator_requests").all()).toEqual([
      { question: "Ship it?", explainRequestedAt: null },
    ]);
  });

  // Frank, 30 Nov 2026 (A1): one inbox with item tags so UI views can offer separate lists/filters.
  it("adds operator_requests.tags and backfills fixed tags on pre-existing rows idempotently", () => {
    const older: DatabaseSync = new Sqlite(dbFile);
    older.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL, context TEXT, source TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal', channels TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending', answer TEXT, answeredAt TEXT, answeredVia TEXT, answeredFrom TEXT,
        createdAt TEXT NOT NULL, deadline TEXT, timedOutAt TEXT, cancelledAt TEXT, cancelReason TEXT,
        expectsReply INTEGER, options TEXT, remindAt TEXT, escalatedAt TEXT, recommendation TEXT, explainRequestedAt TEXT, pretend INTEGER
      );
      INSERT INTO operator_requests (id, token, question, source, channels, createdAt, expectsReply)
        VALUES ('r-flow', 'k-1', 'Approve?', '{"kind":"flow","runId":"1","dispatchId":"2","stepName":"s"}', '["telegram","in-app"]', '2026-11-25T10:00:00.000Z', 1);
      INSERT INTO operator_requests (id, token, question, source, channels, createdAt, expectsReply)
        VALUES ('r-notice', 'k-2', 'Done.', '{"kind":"cron","cronId":"c1"}', '["in-app"]', '2026-11-25T10:01:00.000Z', 0);
    `);
    older.close();

    let db = getOrchestrationDb();
    expect(columns(db, "operator_requests")).toContain("tags");
    expect(columns(db, "operator_requests")).toContain("escalationStep");
    const rows = db.prepare("SELECT id, tags FROM operator_requests ORDER BY id ASC").all() as Array<{
      id: string;
      tags: string;
    }>;
    expect(rows.map((r) => [r.id, JSON.parse(r.tags)])).toEqual([
      ["r-flow", ["source:flow", "kind:question", "recipient:operator", "channel:telegram", "channel:in-app"]],
      ["r-notice", ["source:cron", "kind:notice", "recipient:operator", "channel:in-app"]],
    ]);

    // Second open must NOT touch rows whose `tags` are already populated (kills a dropped
    // `WHERE tags IS NULL` filter on the SELECT), while still backfilling any NULL row.
    const customTags = ["source:flow", "kind:question", "recipient:operator", "custom-preserved"];
    db.prepare("UPDATE operator_requests SET tags = ? WHERE id = 'r-flow'").run(JSON.stringify(customTags));
    db.prepare(
      `INSERT INTO operator_requests (id, token, question, source, channels, createdAt, expectsReply, tags)
       VALUES ('r-late', 'k-3', 'Late?', '{"kind":"agent","agentId":"main"}', '["in-app"]', '2026-11-25T10:02:00.000Z', 1, NULL)`,
    ).run();

    db = reopen();
    const afterSecondOpen = db.prepare("SELECT id, tags FROM operator_requests ORDER BY id ASC").all() as Array<{
      id: string;
      tags: string;
    }>;
    expect(afterSecondOpen.map((r) => [r.id, JSON.parse(r.tags)])).toEqual([
      ["r-flow", customTags],
      ["r-late", ["source:agent", "kind:question", "recipient:operator", "channel:in-app"]],
      ["r-notice", ["source:cron", "kind:notice", "recipient:operator", "channel:in-app"]],
    ]);

    // Third open with zero NULL rows leaves custom tags untouched.
    db = reopen();
    const rowAfterThird = db.prepare("SELECT tags FROM operator_requests WHERE id = 'r-flow'").get() as {
      tags: string;
    };
    expect(JSON.parse(rowAfterThird.tags)).toEqual(customTags);
  });

  it("adds step-2 unified inbox columns and backfills updatedAt from createdAt idempotently", () => {
    const raw: DatabaseSync = new Sqlite(dbFile);
    raw.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL,
        source TEXT NOT NULL, urgency TEXT NOT NULL DEFAULT 'normal',
        channels TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending',
        deadline TEXT, createdAt TEXT NOT NULL
      );
      INSERT INTO operator_requests (id, token, question, source, createdAt)
        VALUES ('r-legacy', 'tok-l', 'Legacy?', '{"kind":"agent","agentId":"main"}', '2026-12-01T10:00:00.000Z');
    `);
    raw.close();

    let db = getOrchestrationDb();
    expect(columns(db, "operator_requests")).toEqual(
      expect.arrayContaining([
        "revision",
        "revisions",
        "updatedAt",
        "updatedMark",
        "pendingDismissAt",
        "pendingDismissMeta",
      ]),
    );
    expect(db.prepare("SELECT id, updatedAt FROM operator_requests WHERE id = 'r-legacy'").get()).toEqual({
      id: "r-legacy",
      updatedAt: "2026-12-01T10:00:00.000Z",
    });

    // A later explicit updatedAt survives subsequent opens untouched.
    db.prepare("UPDATE operator_requests SET updatedAt = '2026-12-15T00:00:00.000Z' WHERE id = 'r-legacy'").run();
    db = reopen();
    expect(db.prepare("SELECT id, updatedAt FROM operator_requests WHERE id = 'r-legacy'").get()).toEqual({
      id: "r-legacy",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
  });

  it("adds step-2b conversation columns, reply-waiting partial index, and operator_request_cards table", () => {
    const raw: DatabaseSync = new Sqlite(dbFile);
    raw.exec(`
      CREATE TABLE operator_requests (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, question TEXT NOT NULL,
        source TEXT NOT NULL, urgency TEXT NOT NULL DEFAULT 'normal',
        channels TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending',
        deadline TEXT, createdAt TEXT NOT NULL
      );
      INSERT INTO operator_requests (id, token, question, source, createdAt)
        VALUES ('r-s2b', 'tok-s2b', 'Discuss?', '{"kind":"agent","agentId":"main"}', '2026-12-10T10:00:00.000Z');
    `);
    raw.close();

    const db = getOrchestrationDb();
    expect(columns(db, "operator_requests")).toEqual(
      expect.arrayContaining(["optionFromCard", "replyTurnAt", "replyTurnRunId", "agentRepliedAt", "thread"]),
    );
    expect(hasIndex(db, "idx_operator_requests_reply_waiting")).toBe(true);
    expect(hasIndex(db, "idx_operator_request_cards_requestId")).toBe(true);
    expect(tableNames(db)).toContain("operator_request_cards");
  });
});

describe("orchestration schema: repairs at every open", () => {
  it("marks a semantic lint interrupted mid-run as incomplete", () => {
    let db = getOrchestrationDb();
    db.prepare(
      `INSERT INTO flow_semantic_lint_results (id, sourceHash, reviewHash, flowPath, workspaceId, status, createdAt)
       VALUES ('lint-1', 'h', 'r', 'flow.md', 'ws', 'pending', 1)`,
    ).run();
    db = reopen();
    expect(
      db.prepare("SELECT status, error, completedAt FROM flow_semantic_lint_results WHERE id = 'lint-1'").get(),
    ).toMatchObject({
      status: "incomplete",
      error: "Semantic lint was interrupted before completion.",
    });
    const row = db.prepare("SELECT completedAt FROM flow_semantic_lint_results WHERE id = 'lint-1'").get() as {
      completedAt: number;
    };
    expect(row.completedAt).toBeGreaterThan(0);
  });

  it("repairs the reserved System tag for every built-in agent, case-insensitively", () => {
    let db = getOrchestrationDb();
    const systemRows = () =>
      db.prepare("SELECT agentId, tag FROM agent_tags WHERE lower(tag) = 'system' ORDER BY agentId, tag").all();
    expect(systemRows()).toEqual(
      REQUIRED_SYSTEM_AGENT_IDS.toSorted().map((agentId) => ({ agentId, tag: SYSTEM_AGENT_TAG })),
    );

    // An operator (or an older writer) leaves a lower-case duplicate and drops
    // one required agent's tag; the next open puts the canonical row back and
    // takes the duplicate away, keeping the tag's position in the order.
    db.prepare("DELETE FROM agent_tags WHERE agentId = 'passthrough'").run();
    db.prepare("INSERT INTO agent_tags (agentId, tag) VALUES ('engram', 'system')").run();
    db.prepare("UPDATE tag_order SET position = 7 WHERE tag = ?").run(SYSTEM_AGENT_TAG);
    db.prepare("INSERT INTO tag_order (tag, position) VALUES ('system', 9)").run();

    db = reopen();
    expect(systemRows()).toEqual(
      REQUIRED_SYSTEM_AGENT_IDS.toSorted().map((agentId) => ({ agentId, tag: SYSTEM_AGENT_TAG })),
    );
    expect(db.prepare("SELECT tag, position FROM tag_order WHERE lower(tag) = 'system'").all()).toEqual([
      { tag: SYSTEM_AGENT_TAG, position: 7 },
    ]);
  });

  it("seeds the default tag layout once, and never resurrects a tag the operator removed", () => {
    let db = getOrchestrationDb();
    expect(db.prepare("SELECT tag, position FROM tag_order ORDER BY position").all()).toEqual([
      { tag: "Management", position: 0 },
      { tag: "Workers", position: 1 },
      { tag: SYSTEM_AGENT_TAG, position: 2 },
    ]);
    expect(
      db
        .prepare("SELECT agentId, tag FROM agent_tags WHERE tag IN ('Management', 'Workers') ORDER BY tag, agentId")
        .all(),
    ).toEqual([
      { agentId: "coordinator", tag: "Management" },
      { agentId: "main", tag: "Management" },
      { agentId: "general", tag: "Workers" },
    ]);
    expect(db.prepare("SELECT 1 AS hit FROM meta WHERE key = 'agent_tags_seeded'").get()).toEqual({
      hit: 1,
    });

    db.prepare("DELETE FROM tag_order WHERE tag = 'Management'").run();
    db.prepare("DELETE FROM agent_tags WHERE tag = 'Management'").run();

    db = reopen();
    // The marker is the whole point: a seed that re-ran would put a deleted
    // grouping back on every boot.
    expect(db.prepare("SELECT 1 AS hit FROM tag_order WHERE tag = 'Management'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 AS hit FROM agent_tags WHERE tag = 'Management'").get()).toBeUndefined();
    expect(db.prepare("SELECT tag FROM tag_order WHERE tag = 'Workers'").get()).toEqual({
      tag: "Workers",
    });
  });

  it("adds contact_channels position/label/targetMetadata and backfills position idempotently from priority DESC, createdAt ASC", () => {
    // Seed a pre-N-05 contact_channels table without the new columns.
    const raw: DatabaseSync = new Sqlite(dbFile);
    raw.exec(`
      CREATE TABLE contact_lists (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      INSERT INTO contact_lists VALUES ('list_main', 'Main', 'Main', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      CREATE TABLE contacts (
        id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, listId TEXT, displayName TEXT NOT NULL,
        kind TEXT NOT NULL, isPrimary INTEGER NOT NULL DEFAULT 0, metadata TEXT,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      INSERT INTO contacts VALUES ('c1', 'default', 'list_main', 'Op', 'operator', 1, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      CREATE TABLE contact_channels (
        id TEXT PRIMARY KEY, contactId TEXT NOT NULL, listId TEXT, channel TEXT NOT NULL,
        account TEXT, address TEXT NOT NULL, urgencies TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
        verified INTEGER NOT NULL DEFAULT 0, notifyVia TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        UNIQUE(contactId, channel, address)
      );
      INSERT INTO contact_channels VALUES
        ('ch_low',  'c1', 'list_main', 'telegram', NULL, '100', '[]', 1, 0, NULL, '2026-05-14T10:00:00.000Z', '2026-05-14T10:00:00.000Z'),
        ('ch_high', 'c1', 'list_main', 'whatsapp', NULL, '+1',  '[]', 4, 0, NULL, '2026-08-01T10:00:00.000Z', '2026-08-01T10:00:00.000Z'),
        ('ch_tie1', 'c1', 'list_main', 'email',    NULL, 'a@x', '[]', 3, 1, NULL, '2026-05-15T10:00:00.000Z', '2026-05-15T10:00:00.000Z'),
        ('ch_tie2', 'c1', 'list_main', 'email',    NULL, 'b@x', '[]', 3, 1, NULL, '2026-05-20T10:00:00.000Z', '2026-05-20T10:00:00.000Z');
    `);
    raw.close();

    let db = getOrchestrationDb();
    expect(columns(db, "contact_channels")).toEqual(expect.arrayContaining(["position", "label", "targetMetadata"]));
    const firstPass = db
      .prepare("SELECT id, position FROM contact_channels WHERE contactId = 'c1' ORDER BY position ASC")
      .all();
    expect(firstPass).toEqual([
      { id: "ch_high", position: 0 },
      { id: "ch_tie1", position: 1 },
      { id: "ch_tie2", position: 2 },
      { id: "ch_low", position: 3 },
    ]);

    // Manual reorder must survive a second open (backfill is guarded by WHERE position IS NULL).
    db.prepare("UPDATE contact_channels SET position = 0 WHERE id = 'ch_low'").run();
    db.prepare("UPDATE contact_channels SET position = 3 WHERE id = 'ch_high'").run();
    db = reopen();
    const secondPass = db
      .prepare("SELECT id, position FROM contact_channels WHERE contactId = 'c1' ORDER BY position ASC")
      .all();
    expect(secondPass).toEqual([
      { id: "ch_low", position: 0 },
      { id: "ch_tie1", position: 1 },
      { id: "ch_tie2", position: 2 },
      { id: "ch_high", position: 3 },
    ]);
  });

  it("migrates untouched stock Sleep to urgent.ring = false once, leaving operator-edited Sleep alone (T-1204)", () => {
    // Open once to build the schema, then simulate a pre-T-1204 database without the migration marker.
    const initial = getOrchestrationDb();
    const t0 = "2026-12-01T10:00:00.000Z";
    const tEdit = "2026-12-02T12:00:00.000Z";
    const oldStockSleep = JSON.stringify({
      urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
      normal: { channels: [], strategy: "all-at-once" },
      low: { channels: [], strategy: "all-at-once" },
    });
    const editedChannelsSleep = JSON.stringify({
      urgent: { channels: ["push", "telegram", "email"], strategy: "all-at-once" },
      normal: { channels: [], strategy: "all-at-once" },
      low: { channels: [], strategy: "all-at-once" },
    });
    initial.prepare("DELETE FROM meta WHERE key = 'sleep_mode_urgent_no_ring_migrated'").run();
    const insertContact = initial.prepare(`
      INSERT INTO contacts (id, workspaceId, listId, displayName, kind, isPrimary, metadata, createdAt, updatedAt)
      VALUES (?, 'default', 'list_main', ?, 'operator', 0, NULL, ?, ?)
    `);
    for (const id of ["c_stock", "c_resaved", "c_instructions", "c_channels", "c_renamed"]) {
      insertContact.run(id, id, t0, t0);
    }
    const insert = initial.prepare(`
      INSERT INTO contact_modes (id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt)
      VALUES ('sleep', ?, ?, 1, ?, ?, ?, ?)
    `);
    // 1. Untouched stock Sleep -> must be migrated.
    insert.run("c_stock", "Sleep", oldStockSleep, "", t0, t0);
    // 2. Operator saved Sleep later (updatedAt !== createdAt) with same channels -> must be left alone.
    insert.run("c_resaved", "Sleep", oldStockSleep, "", t0, tEdit);
    // 3. Operator added instructions -> must be left alone.
    insert.run("c_instructions", "Sleep", oldStockSleep, "Only wake for fire", t0, t0);
    // 4. Operator changed channels -> must be left alone.
    insert.run("c_channels", "Sleep", editedChannelsSleep, "", t0, t0);
    // 5. Operator renamed Sleep -> must be left alone.
    insert.run("c_renamed", "Night", oldStockSleep, "", t0, t0);

    let db = reopen();
    const readRouting = (contactId: string) =>
      JSON.parse(
        (
          db.prepare("SELECT routing FROM contact_modes WHERE contactId = ? AND id = 'sleep'").get(contactId) as {
            routing: string;
          }
        ).routing,
      );

    expect(readRouting("c_stock").urgent).toEqual({
      channels: ["push", "telegram"],
      strategy: "all-at-once",
      ring: false,
    });
    expect(readRouting("c_resaved").urgent).toEqual({ channels: ["push", "telegram"], strategy: "all-at-once" });
    expect(readRouting("c_instructions").urgent).toEqual({ channels: ["push", "telegram"], strategy: "all-at-once" });
    expect(readRouting("c_channels").urgent).toEqual({
      channels: ["push", "telegram", "email"],
      strategy: "all-at-once",
    });
    expect(readRouting("c_renamed").urgent).toEqual({ channels: ["push", "telegram"], strategy: "all-at-once" });

    // Once migrated, if the operator later re-enables ringing on Sleep, reopening must never revert it.
    db.prepare("UPDATE contact_modes SET routing = ? WHERE contactId = 'c_stock' AND id = 'sleep'").run(oldStockSleep);
    db = reopen();
    expect(readRouting("c_stock").urgent).toEqual({ channels: ["push", "telegram"], strategy: "all-at-once" });
  });

  it("migrateBuiltInAwayMode adds built-in Away once for seeded installs, skips existing Away (any case), is idempotent, and leaves other modes and active mode untouched", () => {
    const t0 = "2026-12-01T00:00:00.000Z";
    const deskRouting = JSON.stringify({
      urgent: { channels: ["push", "in-app"], strategy: "all-at-once" },
      normal: { channels: ["in-app"], strategy: "all-at-once" },
      low: { channels: ["in-app"], strategy: "all-at-once" },
    });
    const customAwayRouting = JSON.stringify({
      urgent: { channels: ["telegram"], strategy: "all-at-once" },
      normal: { channels: ["push"], strategy: "best-one" },
      low: { channels: [], strategy: "all-at-once" },
    });

    // Case 1: Existing seeded primary operator without any Away mode gets built-in Away,
    // while Desk, Sleep, active mode, and a teammate contact stay untouched.
    const tmpA = mkdtempSync(join(tmpdir(), "orch-away-add-"));
    try {
      const dbPath = join(tmpA, "orchestration.db");
      const openDb = () => {
        const conn = new Sqlite(dbPath);
        ensureOrchestrationSchema(conn);
        return conn;
      };
      let db = openDb();
      db.prepare("DELETE FROM meta WHERE key = 'built_in_away_mode_migrated'").run();
      db.prepare(
        `INSERT INTO contacts (id, workspaceId, listId, displayName, kind, isPrimary, metadata, createdAt, updatedAt)
         VALUES ('op_1', 'default', 'list_main', 'Operator', 'operator', 1, NULL, ?, ?)`,
      ).run(t0, t0);
      db.prepare(
        `INSERT INTO contacts (id, workspaceId, listId, displayName, kind, isPrimary, metadata, createdAt, updatedAt)
         VALUES ('mate_1', 'default', 'list_main', 'Teammate', 'person', 0, NULL, ?, ?)`,
      ).run(t0, t0);
      const insertMode = db.prepare(
        `INSERT INTO contact_modes (id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertMode.run("mode_desk", "op_1", "Desk", 0, deskRouting, "At the desk", t0, t0);
      insertMode.run("mode_mate", "mate_1", "Focus", 0, deskRouting, "", t0, t0);
      db.prepare(
        `INSERT INTO contact_active_modes (contactId, modeId, modeName, setBy, setAt, updatedAt)
         VALUES ('op_1', 'mode_desk', 'Desk', ?, ?, ?)`,
      ).run(JSON.stringify({ kind: "operator" }), t0, t0);
      db.close();

      db = openDb();
      const opModes = db
        .prepare(
          "SELECT id, name, builtIn, routing, instructions FROM contact_modes WHERE contactId = 'op_1' ORDER BY id",
        )
        .all() as Array<{ id: string; name: string; builtIn: number; routing: string; instructions: string }>;
      expect(opModes.map((m) => m.id)).toEqual(["away", "mode_desk"]);
      const awayRow = opModes.find((m) => m.id === "away")!;
      expect(awayRow.name).toBe("Away");
      expect(awayRow.builtIn).toBe(1);
      expect(awayRow.instructions).toBe("");
      expect(JSON.parse(awayRow.routing)).toEqual({
        urgent: { channels: ["push", "telegram", "in-app"], strategy: "all-at-once" },
        normal: { channels: ["push", "in-app"], strategy: "all-at-once" },
        low: { channels: ["in-app"], strategy: "all-at-once" },
      });
      // Desk mode and active mode are completely untouched.
      const deskRow = opModes.find((m) => m.id === "mode_desk")!;
      expect(deskRow.routing).toBe(deskRouting);
      expect(deskRow.instructions).toBe("At the desk");
      const activeRow = db
        .prepare("SELECT modeId, modeName FROM contact_active_modes WHERE contactId = 'op_1'")
        .get() as { modeId: string; modeName: string };
      expect(activeRow).toEqual({ modeId: "mode_desk", modeName: "Desk" });
      // Non-operator teammate never receives built-in Away.
      const mateModes = db.prepare("SELECT id FROM contact_modes WHERE contactId = 'mate_1'").all() as Array<{
        id: string;
      }>;
      expect(mateModes.map((m) => m.id)).toEqual(["mode_mate"]);

      // Running a second time (even if the meta marker is absent) is a safe no-op.
      db.prepare("DELETE FROM meta WHERE key = 'built_in_away_mode_migrated'").run();
      db.close();
      db = openDb();
      const afterSecond = db
        .prepare("SELECT id FROM contact_modes WHERE contactId = 'op_1' ORDER BY id")
        .all() as Array<{ id: string }>;
      expect(afterSecond.map((m) => m.id)).toEqual(["away", "mode_desk"]);

      // Deleting Away after migration and reopening does not resurrect it.
      db.prepare("DELETE FROM contact_modes WHERE contactId = 'op_1' AND id = 'away'").run();
      db.close();
      db = openDb();
      const afterDelete = db
        .prepare("SELECT id FROM contact_modes WHERE contactId = 'op_1' ORDER BY id")
        .all() as Array<{ id: string }>;
      expect(afterDelete.map((m) => m.id)).toEqual(["mode_desk"]);
      db.close();
    } finally {
      rmSync(tmpA, { recursive: true, force: true });
    }

    // Case 2: Existing install that already has a custom mode named "Away" (any capitals or surrounding spaces) keeps its own.
    for (const existingName of ["Away", "away", "AWAY", "  aWaY  "]) {
      const tmpB = mkdtempSync(join(tmpdir(), "orch-away-existing-"));
      try {
        const dbPath = join(tmpB, "orchestration.db");
        const openDb = () => {
          const conn = new Sqlite(dbPath);
          ensureOrchestrationSchema(conn);
          return conn;
        };
        let db = openDb();
        db.prepare("DELETE FROM meta WHERE key = 'built_in_away_mode_migrated'").run();
        db.prepare(
          `INSERT INTO contacts (id, workspaceId, listId, displayName, kind, isPrimary, metadata, createdAt, updatedAt)
           VALUES ('op_1', 'default', 'list_main', 'Operator', 'operator', 1, NULL, ?, ?)`,
        ).run(t0, t0);
        db.prepare(
          `INSERT INTO contact_modes (id, contactId, name, builtIn, routing, instructions, createdAt, updatedAt)
           VALUES ('mode_custom_away', 'op_1', ?, 0, ?, 'My custom away', ?, ?)`,
        ).run(existingName, customAwayRouting, t0, t0);
        db.prepare(
          `INSERT INTO contact_active_modes (contactId, modeId, modeName, setBy, setAt, updatedAt)
           VALUES ('op_1', 'mode_custom_away', ?, ?, ?, ?)`,
        ).run(existingName, JSON.stringify({ kind: "operator" }), t0, t0);
        db.close();

        db = openDb();
        const modes = db
          .prepare("SELECT id, name, builtIn, routing, instructions FROM contact_modes WHERE contactId = 'op_1'")
          .all() as Array<{ id: string; name: string; builtIn: number; routing: string; instructions: string }>;
        expect(modes).toEqual([
          {
            id: "mode_custom_away",
            name: existingName,
            builtIn: 0,
            routing: customAwayRouting,
            instructions: "My custom away",
          },
        ]);
        const active = db
          .prepare("SELECT modeId, modeName FROM contact_active_modes WHERE contactId = 'op_1'")
          .get() as { modeId: string; modeName: string };
        expect(active).toEqual({ modeId: "mode_custom_away", modeName: existingName });
        db.close();
      } finally {
        rmSync(tmpB, { recursive: true, force: true });
      }
    }

    // Case 3: Unseeded primary operator (no modes yet) is left empty so seeding inserts all six modes later.
    const tmpC = mkdtempSync(join(tmpdir(), "orch-away-unseeded-"));
    try {
      const dbPath = join(tmpC, "orchestration.db");
      const openDb = () => {
        const conn = new Sqlite(dbPath);
        ensureOrchestrationSchema(conn);
        return conn;
      };
      let db = openDb();
      db.prepare("DELETE FROM meta WHERE key = 'built_in_away_mode_migrated'").run();
      db.prepare(
        `INSERT INTO contacts (id, workspaceId, listId, displayName, kind, isPrimary, metadata, createdAt, updatedAt)
         VALUES ('op_1', 'default', 'list_main', 'Operator', 'operator', 1, NULL, ?, ?)`,
      ).run(t0, t0);
      db.close();

      db = openDb();
      const modes = db.prepare("SELECT id FROM contact_modes WHERE contactId = 'op_1'").all();
      expect(modes).toEqual([]);
      db.close();
    } finally {
      rmSync(tmpC, { recursive: true, force: true });
    }
  });
});
