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
      ]);
    } finally {
      db.close();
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
