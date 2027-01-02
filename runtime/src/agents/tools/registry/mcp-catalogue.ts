/**
 * The MCP tools each agent's runs expose, as the last run listed them.
 *
 * The static catalogue (`./catalog.ts`) holds the tools the platform and its
 * plugins register. An MCP server's tools are not registered anywhere: every
 * run connects to the configured servers and lists them
 * (`../../pi-bundle-mcp-tools.ts`), and what it finds depends on the agent's
 * workspace, the config and whether the turn is the owner's. So the run writes
 * what it listed here, and the readers that decide what an agent may find and
 * load (the hydrated `context_search` catalogue, `tools_search`, `tools_load`
 * and its gates) read it beside the static catalogue.
 *
 * In memory only. Every run lists its servers before the model is called, so
 * after a restart the first run of an agent fills its rows before any search
 * of that run can read them. Keyed by agent alone: an agent runs in one
 * workspace, and a sandboxed run lists nothing, so it never writes here.
 *
 * ONE store per process, on `resolveGlobalSingleton`: `tools_load` is
 * registered through a plugin-sdk seam whose module graph is evaluated a
 * second time, and a module-scoped Map would leave the run's writes in one
 * copy and the loader reading the other.
 */

import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { getTool, type ToolEntry } from "./catalog.js";

/** One tool a server listed, under the name the run exposes it by. */
export type McpCatalogueTool = {
  name: string;
  description: string;
  parameters?: unknown;
};

/** One server as a run found it. */
export type McpCatalogueServer = {
  serverName: string;
  /** The server's own account of itself: its handshake instructions, else its description. */
  about?: string;
  /**
   * Bound to a signed-request destination: the server acts as this instance,
   * so its tools reach an owner's turn only (`senderIsOwner` in the runtime).
   */
  ownerOnly: boolean;
  /** The operator's `resident: true`: its tools attach every turn and are never loaded. */
  resident: boolean;
  tools: McpCatalogueTool[];
};

/** A tool row with the server it came from. */
export type AgentMcpTool = McpCatalogueTool & Omit<McpCatalogueServer, "tools">;

const store = resolveGlobalSingleton(
  Symbol.for("player-one.tool-registry.mcp-catalogue.v1"),
  () => new Map<string, Map<string, McpCatalogueServer>>(),
);

/**
 * Replace an agent's servers with what this run listed.
 *
 * `kept` names the servers the run deliberately did not list (a signed server
 * on a turn that is not the owner's): their rows from an earlier run stay, so
 * a visitor's turn does not erase what the owner's next search should find.
 * Every other server the run did not list is gone: removed from the config, or
 * failing to start.
 */
export function recordAgentMcpServers(
  agentId: string,
  servers: readonly McpCatalogueServer[],
  kept: readonly string[] = [],
): void {
  if (!agentId) {
    return;
  }
  const previous = store.get(agentId);
  const next = new Map<string, McpCatalogueServer>();
  // A run never exposes one name twice, so a kept row gives way to a name
  // this run listed from another server: that is the tool the name means now.
  const listed = new Set(servers.flatMap((server) => server.tools.map((tool) => tool.name)));
  for (const name of kept) {
    const server = previous?.get(name);
    if (server && !servers.some((fresh) => fresh.serverName === name)) {
      next.set(name, { ...server, tools: server.tools.filter((tool) => !listed.has(tool.name)) });
    }
  }
  for (const server of servers) {
    next.set(server.serverName, server);
  }
  if (next.size === 0) {
    store.delete(agentId);
    return;
  }
  store.set(agentId, next);
}

/** Every MCP tool the agent's last run listed, resident ones included. */
export function listAgentMcpTools(agentId: string): AgentMcpTool[] {
  const servers = store.get(agentId);
  if (!servers) {
    return [];
  }
  const rows: AgentMcpTool[] = [];
  for (const { tools, ...server } of servers.values()) {
    for (const tool of tools) {
      rows.push({ ...server, ...tool });
    }
  }
  return rows;
}

/** The agent's MCP tool by its exposed name. */
export function findAgentMcpTool(agentId: string, name: string): AgentMcpTool | undefined {
  return listAgentMcpTools(agentId).find((tool) => tool.name === name);
}

/** Whether `name` is registered in the static catalogue or listed by any agent's MCP server. */
export function isKnownToolName(name: string): boolean {
  if (getTool(name) !== undefined) {
    return true;
  }
  for (const agentId of store.keys()) {
    if (findAgentMcpTool(agentId, name)) {
      return true;
    }
  }
  return false;
}

/**
 * The MCP tools an agent finds and loads: not a resident server's, which are
 * on every turn already, and not one whose name the static catalogue holds,
 * which is that tool's (the run never exposes a second tool under a taken name).
 */
export function loadableAgentMcpTools(agentId: string): AgentMcpTool[] {
  return listAgentMcpTools(agentId).filter((tool) => !tool.resident && getTool(tool.name) === undefined);
}

/** How much of the tool's own description the summary carries, and of the server's account. */
const SUMMARY_DESCRIPTION_CHARS = 240;
const SUMMARY_ABOUT_CHARS = 130;

function clipped(text: string, limit: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) {
    return line;
  }
  const cut = line.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${space >= limit / 2 ? cut.slice(0, space) : cut}…`;
}

/**
 * What the judge reads about an MCP tool. The server's name comes first, so a
 * brief that names the service finds every tool it offers, and the tool's own
 * description and the server's account follow, each cut short: about 400
 * characters at most, the candidate's own limit (`CANDIDATE_TEXT_LIMITS`).
 */
export function mcpToolSummary(tool: AgentMcpTool): string {
  const description = clipped(tool.description, SUMMARY_DESCRIPTION_CHARS);
  const about = tool.about ? clipped(tool.about, SUMMARY_ABOUT_CHARS) : "";
  const head = `MCP server "${tool.serverName}"`;
  return `${head}: ${description || tool.name}${about ? ` (server: ${about})` : ""}`;
}

/** An MCP tool as a catalogue row, for the readers that take the static catalogue's rows. */
export function mcpToolEntry(tool: AgentMcpTool): ToolEntry {
  return {
    name: tool.name,
    description: tool.description,
    summary: mcpToolSummary(tool),
    ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
    source: "mcp",
  };
}

/** The agent's loadable MCP tools as catalogue rows. */
export function agentMcpToolEntries(agentId: string): ToolEntry[] {
  return loadableAgentMcpTools(agentId).map(mcpToolEntry);
}

/** Test seam: forget every agent's servers. */
export function __resetMcpToolCatalogueForTest(): void {
  store.clear();
}
