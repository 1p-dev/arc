import type { DatabaseSync } from "node:sqlite";

/**
 * A harness agent's own MCP servers in 1p.db (harness agents plan, decision
 * 13: "a harness agent may add a server for itself, with Frank's yes for any
 * that needs a secret"). Called once from `migratePlayerOneDb`, the one
 * migration owner, after `ensureAgentHarnessSchema`. A new table only, so a
 * fresh database and a migrated one take the same path.
 *
 * One row per server an agent added for itself: its name, unique for the
 * agent, and its entry as `mcp.servers` would hold it (`entry_json`), which no
 * other agent is given and which never joins the instance's registry.
 * `approval` says how it got here: `none` for a server that holds no Vault
 * key, added at once, or the permission request (`operator:<id>`) the operator
 * said yes to for one that does. `agents/harness-mcp-own-store.ts` is the only
 * module that reads or writes it.
 *
 * `agent_id` is the agent's registered id as `agentProfileRowKey` spells it,
 * not a foreign key, since registrations live in files; the rows go with their
 * agent (`removeAgentRecord`, agents/agent-record/remove.ts).
 */
export function ensureAgentMcpServersSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_mcp_servers (
      agent_id    TEXT NOT NULL,
      name        TEXT NOT NULL,
      entry_json  TEXT NOT NULL,
      approval    TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (agent_id, name)
    )
  `);
}
