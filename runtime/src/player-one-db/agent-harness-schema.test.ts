import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ensureAgentHarnessSchema } from "./agent-harness-schema.js";
import { migratePlayerOneDb, PLAYER_ONE_DB_SCHEMA_VERSION } from "./schema.js";

/**
 * The `agent_harness` table's migration (plan `harness-agents`, part 2): a new
 * table only, made by the one migration owner, safe to run again, and the
 * schema version that records it is named and chained, never a literal.
 */

describe("the agent_harness schema", () => {
  it("is a named constant chained after memory spaces, never a literal, and the one an agent's own MCP servers follow", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const AGENT_HARNESS_SCHEMA_VERSION = MEMORY_SPACES_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const AGENT_MCP_SERVERS_SCHEMA_VERSION = AGENT_HARNESS_SCHEMA_VERSION \+ 1;/);
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
      const columns = (db.prepare("PRAGMA table_info(agent_harness)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
      expect(columns).toEqual([
        "agent_id",
        "harness",
        "machine",
        "account",
        "reach",
        "read_only",
        "model",
        "models_json",
        "mcp_servers_json",
        "created_at",
        "updated_at",
        "effort",
        "model_set_by",
        "routing_profile",
        "routing_profile_set_by",
        "seat_json",
        "sign_in_home",
      ]);
    } finally {
      db.close();
    }
  });

  // The agent's default effort came later: a table made before it gains the column, and its rows read as none.
  it("adds the effort column to a table made before it, keeping its rows", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE agent_harness (
        agent_id TEXT PRIMARY KEY, harness TEXT NOT NULL, machine TEXT,
        account TEXT NOT NULL CHECK (account IN ('arc', 'own')), reach TEXT NOT NULL CHECK (reach IN ('folder', 'computer')),
        read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)), model TEXT,
        models_json TEXT NOT NULL DEFAULT '[]', mcp_servers_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      db.prepare(
        `INSERT INTO agent_harness (agent_id, harness, account, reach, created_at, updated_at)
         VALUES ('robin', 'claude', 'arc', 'folder', 'now', 'now')`,
      ).run();
      ensureAgentHarnessSchema(db);
      ensureAgentHarnessSchema(db);
      expect(db.prepare("SELECT agent_id, effort FROM agent_harness").all()).toEqual([
        { agent_id: "robin", effort: null },
      ]);
    } finally {
      db.close();
    }
  });

  // The sign-in home came after routing_profile: a 1p.db upgraded from before it opens with the column, rows kept as none.
  it("adds the sign_in_home column to a database made before it, keeping its rows", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE agent_harness (
        agent_id TEXT PRIMARY KEY, harness TEXT NOT NULL, machine TEXT,
        account TEXT NOT NULL CHECK (account IN ('arc', 'own')), reach TEXT NOT NULL CHECK (reach IN ('folder', 'computer')),
        read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)), model TEXT,
        models_json TEXT NOT NULL DEFAULT '[]', mcp_servers_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, effort TEXT, model_set_by TEXT, routing_profile TEXT)`);
      db.prepare(
        `INSERT INTO agent_harness (agent_id, harness, account, reach, created_at, updated_at)
         VALUES ('robin', 'antigravity', 'own', 'computer', 'now', 'now')`,
      ).run();
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT agent_id, sign_in_home FROM agent_harness").all()).toEqual([
        { agent_id: "robin", sign_in_home: null },
      ]);
    } finally {
      db.close();
    }
  });

  // The machine seat and the sign-in home came in separately: a 1p.db from before both, or from a build that had only
  // the sign-in home, opens with both columns and keeps its rows, with no schema version of its own.
  it("adds seat_json and sign_in_home to a database made before either or with only the sign-in home", () => {
    const before = `agent_id TEXT PRIMARY KEY, harness TEXT NOT NULL, machine TEXT,
        account TEXT NOT NULL CHECK (account IN ('arc', 'own')), reach TEXT NOT NULL CHECK (reach IN ('folder', 'computer')),
        read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)), model TEXT,
        models_json TEXT NOT NULL DEFAULT '[]', mcp_servers_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, effort TEXT, model_set_by TEXT, routing_profile TEXT`;
    for (const [extra, home] of [
      ["", null],
      [", sign_in_home TEXT", "agy2-home"],
    ] as const) {
      const db = new DatabaseSync(":memory:");
      try {
        db.exec(`CREATE TABLE agent_harness (${before}${extra})`);
        db.prepare(
          `INSERT INTO agent_harness (agent_id, harness, account, reach, created_at, updated_at${home ? ", sign_in_home" : ""})
           VALUES ('robin', 'antigravity', 'own', 'computer', 'now', 'now'${home ? `, '${home}'` : ""})`,
        ).run();
        migratePlayerOneDb(db);
        ensureAgentHarnessSchema(db);
        const columns = (db.prepare("PRAGMA table_info(agent_harness)").all() as Array<{ name: string }>).map(
          (column) => column.name,
        );
        expect(columns).toEqual(expect.arrayContaining(["seat_json", "sign_in_home"]));
        expect(db.prepare("SELECT agent_id, seat_json, sign_in_home FROM agent_harness").all()).toEqual([
          { agent_id: "robin", seat_json: null, sign_in_home: home },
        ]);
        expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
          value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
        });
      } finally {
        db.close();
      }
    }
  });

  it("can run again over a table that already has rows, and keeps them", () => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureAgentHarnessSchema(db);
      db.prepare(
        `INSERT INTO agent_harness (agent_id, harness, account, reach, created_at, updated_at)
         VALUES ('robin', 'claude', 'arc', 'folder', 'now', 'now')`,
      ).run();
      ensureAgentHarnessSchema(db);
      expect(db.prepare("SELECT agent_id, read_only, models_json FROM agent_harness").all()).toEqual([
        { agent_id: "robin", read_only: 0, models_json: "[]" },
      ]);
    } finally {
      db.close();
    }
  });
});
