import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ensureAgentMcpServersSchema } from "./agent-mcp-servers-schema.js";
import { migratePlayerOneDb, PLAYER_ONE_DB_SCHEMA_VERSION } from "./schema.js";

/**
 * The `agent_mcp_servers` table's migration (harness agents plan, decision
 * 13): a new table only, made by the one migration owner, safe to run again,
 * and the schema version that records it is named and chained, never a literal.
 */

describe("the agent_mcp_servers schema", () => {
  it("is a named constant chained after harness agents, never a literal, and followed by the memory-accounts vault index", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.ts"), "utf8");
    expect(source).toMatch(/const AGENT_MCP_SERVERS_SCHEMA_VERSION = AGENT_HARNESS_SCHEMA_VERSION \+ 1;/);
    expect(source).toMatch(/const MEMORY_ACCOUNTS_VAULT_INDEX_SCHEMA_VERSION = AGENT_MCP_SERVERS_SCHEMA_VERSION \+ 1;/);
    const db = new DatabaseSync(":memory:");
    try {
      migratePlayerOneDb(db);
      expect(db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get()).toEqual({
        value: String(PLAYER_ONE_DB_SCHEMA_VERSION),
      });
      const columns = (db.prepare("PRAGMA table_info(agent_mcp_servers)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
      expect(columns).toEqual(["agent_id", "name", "entry_json", "approval", "created_at", "updated_at"]);
    } finally {
      db.close();
    }
  });

  it("can run again over a table that already has rows, and keeps them", () => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureAgentMcpServersSchema(db);
      db.prepare(
        `INSERT INTO agent_mcp_servers (agent_id, name, entry_json, approval, created_at, updated_at)
         VALUES ('robin', 'docs', '{"url":"https://docs.example.com/mcp"}', 'none', 'now', 'now')`,
      ).run();
      ensureAgentMcpServersSchema(db);
      expect(db.prepare("SELECT agent_id, name, approval FROM agent_mcp_servers").all()).toEqual([
        { agent_id: "robin", name: "docs", approval: "none" },
      ]);
    } finally {
      db.close();
    }
  });
});
