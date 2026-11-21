import { claudeCodeScrubsEnvName } from "../acp/control-plane/harness-mcp-servers.js";
import { harnessDefinition, type HarnessId } from "../canon/harnesses/index.js";
import type { McpServerRequestChange } from "../canon/permission-requests-mcp-server.js";
import {
  type AgentMcpServerCheck,
  AGENT_MCP_SERVER_LIMITS,
  checkAgentMcpServer,
} from "../config/agent-mcp-server-check.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { normalizeConfiguredMcpServers } from "../config/mcp-config.js";
import { harnessAgentHome } from "./agent-harness/start-target.js";
import { getAgentHarness } from "./agent-harness/store.js";
import { listAgentOwnMcpServers, operatorApproval, putAgentOwnMcpServer } from "./harness-mcp-own-store.js";
import { mayHaveOwnMcpServers, OWN_MCP_SERVERS_REFUSAL } from "./harness-permissions/index.js";

/**
 * A harness agent's own MCP servers (harness agents plan, decision 13): the
 * one check, against the agent's own home and the registry, that the session
 * tool, the card's `checkChange` and the card's apply all ask, and the apply
 * itself. Only a harness agent has servers of its own; they go to its own
 * list and to no other agent's, never to `mcp.servers`.
 */

type Deps = {
  loadConfig?: () => PlayerOneConfig;
  /** The agent's home, the only place a path in its server may name: its workspace, as its sessions start in it. */
  homeOf?: (agentId: string) => string;
  /** The agent's harness, or undefined for an agent that is no harness agent. */
  harnessOf?: (agentId: string) => HarnessId | undefined;
  ownServers?: typeof listAgentOwnMcpServers;
};

/** The check for one server an agent would add for itself, refused for an agent that is no harness agent or is full. */
export function checkOwnMcpServer(
  params: { agentId: string; name: unknown; server: unknown },
  deps: Deps = {},
): AgentMcpServerCheck {
  const harness = (deps.harnessOf ?? ((agentId) => getAgentHarness(agentId)?.harness))(params.agentId);
  if (!mayHaveOwnMcpServers(harness)) {
    return { ok: false, reason: OWN_MCP_SERVERS_REFUSAL };
  }
  const cfg = (deps.loadConfig ?? loadConfig)();
  const checked = checkAgentMcpServer({
    name: params.name,
    server: params.server,
    home: (deps.homeOf ?? harnessAgentHome)(params.agentId),
    registryNames: new Set(Object.keys(normalizeConfiguredMcpServers(cfg.mcp?.servers))),
  });
  if (!checked.ok) {
    return checked;
  }
  // Refused now rather than left out at every session start (`harness-mcp-servers.ts`), card and all.
  const env = checked.entry.env;
  const blanked =
    harnessDefinition(harness).mcp.quirks.includes("scrubs-credential-env-names") && env && typeof env === "object"
      ? Object.keys(env).filter(claudeCodeScrubsEnvName)
      : [];
  if (blanked.length > 0) {
    return {
      ok: false,
      reason: `${harnessDefinition(harness).displayName} blanks ${blanked.join(", ")} on its way to a server, so the server would start without ${blanked.length === 1 ? "it" : "them"}: give the variable a name that does not read as a key`,
    };
  }
  const held = (deps.ownServers ?? listAgentOwnMcpServers)(params.agentId);
  if (!held.some((server) => server.name === checked.name) && held.length >= AGENT_MCP_SERVER_LIMITS.servers) {
    return {
      ok: false,
      reason: `you hold ${AGENT_MCP_SERVER_LIMITS.servers} servers of your own, the most an agent holds: remove one first`,
    };
  }
  return checked;
}

/**
 * The operator said yes: the server the card carried, checked again as it is
 * now, written to the agent's own list with the card beside it. One that no
 * longer passes (the registry took its name, its home moved) changes nothing
 * and says why.
 */
export async function applyMcpServerRequest(
  params: { agentId: string; requestId: string; change: McpServerRequestChange },
  deps: Deps & { put?: typeof putAgentOwnMcpServer } = {},
): Promise<void> {
  const checked = checkOwnMcpServer(
    { agentId: params.agentId, name: params.change.name, server: params.change.server },
    deps,
  );
  if (!checked.ok) {
    throw new Error(`Nothing was changed: ${checked.reason}.`);
  }
  await (deps.put ?? putAgentOwnMcpServer)({
    agentId: params.agentId,
    name: checked.name,
    entry: checked.entry,
    approval: operatorApproval(params.requestId),
  });
}
