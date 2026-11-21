import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { agentProfileRowKey } from "./agent-profiles/store.js";

/**
 * The `agent_mcp_servers` table of 1p.db: every read and write of it (schema
 * in `player-one-db/agent-mcp-servers-schema.ts`). A harness agent's own MCP
 * servers, given to its sessions and to no other agent's, and never part of
 * the instance's registry (`mcp.servers`).
 *
 * Written only after `checkAgentMcpServer` (`config/agent-mcp-server-check.ts`)
 * said yes, by the session tool for a server that holds no Vault key and by
 * the permission request's apply for one the operator approved; read by the
 * session's MCP list (`acp/control-plane/harness-mcp-session.ts`). A row whose
 * entry will not parse reads as no server.
 */

export const AGENT_MCP_SERVERS_TABLE = "agent_mcp_servers";

/** An approval's start when the operator said yes on a card: `operator:<request id>`. */
export const OPERATOR_APPROVAL_PREFIX = "operator:";

/** The approval a row carries: the operator's card, or none for a server that holds no key. */
export function operatorApproval(requestId: string): string {
  return `${OPERATOR_APPROVAL_PREFIX}${requestId}`;
}

export type AgentOwnMcpServer = {
  agentId: string;
  name: string;
  entry: Record<string, unknown>;
  /** `none`, or the permission request the operator said yes to (`operator:<id>`). */
  approval: string;
};

type Row = { agent_id: string; name: string; entry_json: string; approval: string };

function entryOf(json: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function rowOf(row: Row): AgentOwnMcpServer | undefined {
  const entry = entryOf(row.entry_json);
  return entry ? { agentId: row.agent_id, name: row.name, entry, approval: row.approval } : undefined;
}

/** The agent's own servers, by name. */
export function listAgentOwnMcpServers(agentId: string): AgentOwnMcpServer[] {
  const key = agentProfileRowKey(agentId);
  if (!key) {
    return [];
  }
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT agent_id, name, entry_json, approval FROM ${AGENT_MCP_SERVERS_TABLE} WHERE agent_id = ? ORDER BY name`,
    )
    .all(key) as Row[];
  return rows.flatMap((row) => rowOf(row) ?? []);
}

/** Add or replace one of the agent's own servers. One statement, so a repeat writes the same row. */
export async function putAgentOwnMcpServer(server: AgentOwnMcpServer): Promise<void> {
  const key = agentProfileRowKey(server.agentId);
  if (!key) {
    throw new Error("an agent's own MCP server needs the agent's id");
  }
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  await runPlayerOneDbWrite(() => {
    db.prepare(
      `INSERT INTO ${AGENT_MCP_SERVERS_TABLE} (agent_id, name, entry_json, approval, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, name) DO UPDATE SET
         entry_json = excluded.entry_json,
         approval = excluded.approval,
         updated_at = excluded.updated_at`,
    ).run(key, server.name, JSON.stringify(server.entry), server.approval, now, now);
  });
}

/** Remove one of the agent's own servers. Answers whether it was there. */
export async function removeAgentOwnMcpServer(agentId: string, name: string): Promise<boolean> {
  const key = agentProfileRowKey(agentId);
  if (!key) {
    return false;
  }
  const db = getPlayerOneDb();
  let removed = false;
  await runPlayerOneDbWrite(() => {
    removed =
      db.prepare(`DELETE FROM ${AGENT_MCP_SERVERS_TABLE} WHERE agent_id = ? AND name = ?`).run(key, name).changes > 0;
  });
  return removed;
}

/** A deleted agent's servers go with it. */
export function removeAllAgentOwnMcpServers(agentId: string): void {
  const key = agentProfileRowKey(agentId);
  if (key) {
    getPlayerOneDb().prepare(`DELETE FROM ${AGENT_MCP_SERVERS_TABLE} WHERE agent_id = ?`).run(key);
  }
}
