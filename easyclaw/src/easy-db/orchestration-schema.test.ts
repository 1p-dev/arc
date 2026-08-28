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
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "./orchestration-store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync: Sqlite } = require("node:sqlite") as typeof import("node:sqlite");

/** Every table the migrator creates, sorted. A table added anywhere else fails this. */
export const ORCHESTRATION_TABLES = [
  "activities",
  "agent_tags",
  "applied_updates",
  "backup_audit",
  "backup_export_parts",
  "backup_exports",
  "backup_imports",
  "contact_channels",
  "contact_lists",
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
  "flow_run_waits",
  "flow_runs",
  "flow_semantic_lint_results",
  "flow_trigger_state",
  "job_worker_runs",
  "jobs",
  "memory_systems",
  "messages",
  "meta",
  "oauth_sessions",
  "operator_request_deliveries",
  "operator_requests",
  "pending_asks",
  "runs",
  "sandbox_workspace_shares",
  "session_index",
  "session_nudge_state",
  "subscription_registrations",
  "sync_baselines",
  "sync_operations",
  "tag_order",
  "task_sessions",
  "tasks",
  "trash_index",
  "webhook_endpoints",
  "webhook_registrations",
  "workspace_mount_points",
  "workspace_remotes",
  "workspaces",
];

let dir: string;
let dbFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "easy-orchestration-schema-"));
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
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
}

function schemaObjects(db: DatabaseSync): unknown[] {
  return db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all();
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
}

function hasIndex(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name),
  );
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

  it("stamps the flowdown schema version and seeds the main contact list", () => {
    const db = getOrchestrationDb();
    expect(
      db.prepare("SELECT value FROM meta WHERE key = 'flowdown_schema_version'").get(),
    ).toEqual({
      value: "1",
    });
    expect(db.prepare("SELECT id, name FROM contact_lists").all()).toEqual([
      { id: "list_main", name: "Main" },
    ]);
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
      CREATE TABLE session_index (
        sessionKey TEXT PRIMARY KEY, sessionId TEXT NOT NULL DEFAULT '', agentId TEXT NOT NULL DEFAULT 'main',
        title TEXT, isPinned INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0,
        lastTextAt TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, deletedAt TEXT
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
      "INSERT INTO session_index (sessionKey, unread, createdAt, updatedAt) VALUES ('s-unread', 1, '2026-08-01', '2026-08-01'), ('s-read', 0, '2026-08-01', '2026-08-01')",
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
    expect(columns(db, "session_index")).toEqual(
      expect.arrayContaining(["unreadAgentCount", "projectId", "titleSource", "currentPreview"]),
    );
    expect(hasIndex(db, "idx_session_index_unread_count_lastTextAt")).toBe(true);
    expect(hasIndex(db, "idx_memory_systems_memory_id")).toBe(true);
    expect(tableNames(db)).toEqual(ORCHESTRATION_TABLES);
  });

  it("preserves unread state from the boolean-only release when the count column arrives", () => {
    writeOlderStore();
    const db = getOrchestrationDb();
    expect(
      db
        .prepare(
          "SELECT sessionKey, unreadAgentCount, projectId FROM session_index ORDER BY sessionKey",
        )
        .all(),
    ).toEqual([
      { sessionKey: "s-read", unreadAgentCount: 0, projectId: DEFAULT_PROJECT_ID },
      { sessionKey: "s-unread", unreadAgentCount: 1, projectId: DEFAULT_PROJECT_ID },
    ]);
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
    expect(
      db.prepare("SELECT id, acceptedRevision, supersededBy FROM flow_builds ORDER BY id").all(),
    ).toEqual([
      { id: "b-new", acceptedRevision: 2, supersededBy: null },
      { id: "b-old", acceptedRevision: 1, supersededBy: null },
    ]);

    db = reopen();
    expect(
      db
        .prepare(
          "SELECT id, acceptedRevision, supersededBy, supersededAt FROM flow_builds ORDER BY id",
        )
        .all(),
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
      db
        .prepare(
          "SELECT status, error, completedAt FROM flow_semantic_lint_results WHERE id = 'lint-1'",
        )
        .get(),
    ).toMatchObject({
      status: "incomplete",
      error: "Semantic lint was interrupted before completion.",
    });
    const row = db
      .prepare("SELECT completedAt FROM flow_semantic_lint_results WHERE id = 'lint-1'")
      .get() as { completedAt: number };
    expect(row.completedAt).toBeGreaterThan(0);
  });

  it("repairs the reserved System tag for every built-in agent, case-insensitively", () => {
    let db = getOrchestrationDb();
    const systemRows = () =>
      db
        .prepare(
          "SELECT agentId, tag FROM agent_tags WHERE lower(tag) = 'system' ORDER BY agentId, tag",
        )
        .all();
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
    expect(
      db.prepare("SELECT tag, position FROM tag_order WHERE lower(tag) = 'system'").all(),
    ).toEqual([{ tag: SYSTEM_AGENT_TAG, position: 7 }]);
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
        .prepare(
          "SELECT agentId, tag FROM agent_tags WHERE tag IN ('Management', 'Workers') ORDER BY tag, agentId",
        )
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
    expect(
      db.prepare("SELECT 1 AS hit FROM tag_order WHERE tag = 'Management'").get(),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT 1 AS hit FROM agent_tags WHERE tag = 'Management'").get(),
    ).toBeUndefined();
    expect(db.prepare("SELECT tag FROM tag_order WHERE tag = 'Workers'").get()).toEqual({
      tag: "Workers",
    });
  });
});

describe("orchestration schema: marker-gated one-time migrations (deleted in the chunk 02 series)", () => {
  it("imports legacy JSON job files once, then never looks at the directory again", () => {
    // The import reads the store's own directory, so the fixture files sit
    // beside the database.
    const { writeFileSync } = require("node:fs") as typeof import("node:fs");
    writeFileSync(
      join(dir, "job-1.json"),
      JSON.stringify({ id: "job-1", title: "Imported", description: "from json" }),
    );
    writeFileSync(
      join(dir, "job-1.tasks.json"),
      JSON.stringify([{ id: "task-1", title: "t", createdBy: "main" }]),
    );

    let db = getOrchestrationDb();
    expect(db.prepare("SELECT id, title FROM jobs").all()).toEqual([
      { id: "job-1", title: "Imported" },
    ]);
    expect(db.prepare("SELECT id, jobId FROM tasks").all()).toEqual([
      { id: "task-1", jobId: "job-1" },
    ]);
    expect(db.prepare("SELECT 1 AS hit FROM meta WHERE key = 'json_imported'").get()).toEqual({
      hit: 1,
    });

    writeFileSync(
      join(dir, "job-2.json"),
      JSON.stringify({ id: "job-2", title: "Late", description: "" }),
    );
    db = reopen();
    expect(db.prepare("SELECT id FROM jobs ORDER BY id").all()).toEqual([{ id: "job-1" }]);
  });

  it("backfills title provenance from the boolean flags once, and clears the placeholder lock", () => {
    let db = getOrchestrationDb();
    db.prepare(
      `INSERT INTO session_index (sessionKey, title, titleSetByUser, titleSetByAuto, createdAt, updatedAt) VALUES
         ('user-named', 'Mine', 1, 0, '2026-08-01', '2026-08-01'),
         ('auto-named', 'Theirs', 0, 1, '2026-08-01', '2026-08-01'),
         ('placeholder', 'New Agent', 1, 0, '2026-08-01', '2026-08-01'),
         ('unknown', 'Old', 0, 0, '2026-08-01', '2026-08-01')`,
    ).run();
    db.prepare(
      "DELETE FROM meta WHERE key IN ('title_source_backfill_v1', 'title_provenance_placeholder_fix')",
    ).run();

    db = reopen();
    expect(
      db
        .prepare(
          "SELECT sessionKey, titleSource, titleSetByUser FROM session_index ORDER BY sessionKey",
        )
        .all(),
    ).toEqual([
      { sessionKey: "auto-named", titleSource: "auto", titleSetByUser: 0 },
      { sessionKey: "placeholder", titleSource: "user", titleSetByUser: 0 },
      { sessionKey: "unknown", titleSource: null, titleSetByUser: 0 },
      { sessionKey: "user-named", titleSource: "user", titleSetByUser: 1 },
    ]);

    // Marker-gated: a later change to the flags is not re-derived.
    db.prepare(
      "UPDATE session_index SET titleSetByAuto = 1, titleSource = NULL WHERE sessionKey = 'unknown'",
    ).run();
    db = reopen();
    expect(
      db.prepare("SELECT titleSource FROM session_index WHERE sessionKey = 'unknown'").get(),
    ).toEqual({
      titleSource: null,
    });
  });
});
