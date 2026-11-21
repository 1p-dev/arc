import type { PlayerOneConfig } from "../config/config.js";
import { normalizeConfiguredMcpServers } from "../config/mcp-config.js";
import { resolveMcpServerSelection, type SelectedMcpServer } from "../config/mcp-selection.js";
import { getAgentHarness, setAgentHarness } from "./agent-harness/store.js";

/**
 * Which MCP servers a harness agent is given: names in the one registry
 * (`mcp.servers`), kept on its `agent_harness` row (`mcpServers`, lane C's
 * store), Arc's own MCP always added beside them by its client (harness agents
 * plan, decision 13; round contract 6). The page that shows an agent's
 * servers and the agent tool that sets them both come through here, so a
 * selection is checked against the registry the same way whoever makes it.
 */

export type HarnessAgentMcpSelection =
  | { ok: true; agentId: string; servers: SelectedMcpServer[] }
  | { ok: false; reason: "not_a_harness_agent" | "invalid_selection"; error: string };

type Deps = {
  getHarness?: typeof getAgentHarness;
  setHarness?: typeof setAgentHarness;
};

/** The servers a harness agent is given now, by name, in its order; none for an agent that is no harness agent. */
export function readHarnessAgentMcpServers(agentId: string, deps: Deps = {}): string[] {
  return (deps.getHarness ?? getAgentHarness)(agentId)?.mcpServers ?? [];
}

/**
 * Give a harness agent exactly these servers, in this order, from the
 * registry. Refused whole, and nothing written, when it is no harness agent or
 * a name is not a server it can be given (`resolveMcpServerSelection`). An
 * empty list leaves it Arc's own MCP alone. Its next session takes the change.
 */
export async function selectHarnessAgentMcpServers(
  params: { agentId: string; names: readonly unknown[]; cfg: PlayerOneConfig },
  deps: Deps = {},
): Promise<HarnessAgentMcpSelection> {
  const row = (deps.getHarness ?? getAgentHarness)(params.agentId);
  if (!row) {
    return {
      ok: false,
      reason: "not_a_harness_agent",
      error: `${params.agentId} is not a harness agent, so it takes Arc's MCP servers as every agent does.`,
    };
  }
  const selection = resolveMcpServerSelection(normalizeConfiguredMcpServers(params.cfg.mcp?.servers), params.names);
  if (!selection.ok) {
    return { ok: false, reason: "invalid_selection", error: `${selection.error} Nothing was changed.` };
  }
  await (deps.setHarness ?? setAgentHarness)({ ...row, mcpServers: selection.servers.map((server) => server.name) });
  return { ok: true, agentId: row.agentId, servers: selection.servers };
}
