import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { harnessMcpSecretFiller } from "../../vault/harness-mcp-secrets.js";
import { buildHarnessSessionMcpServers, type HarnessSessionMcpServers } from "./harness-mcp-servers.js";

/**
 * The MCP servers one session of a harness agent starts with, for the ACP
 * client's `session/new` (and load and resume, which take the list again):
 * the agent's own selection from its `agent_harness` row, through its
 * harness's MCP step (`harness-mcp-servers.ts`), with `vault:{id}` values
 * filled as the agent itself. Arc's own MCP is the client's to add.
 *
 * Asked for every session: a session whose key's agent is no harness agent
 * (an older chat, a row this image cannot read) gets none. Read fresh at each
 * start, so a selection, a registry entry or a grant changed since applies to
 * the next session and never to a running one. Logged once per start with the
 * counts, never a name's value.
 */

const log = createSubsystemLogger("acp");

const NONE: HarnessSessionMcpServers = { servers: [], notices: [] };

export async function harnessAgentSessionMcpServers(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
}): Promise<HarnessSessionMcpServers> {
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  let row: ReturnType<typeof getAgentHarness>;
  try {
    row = agentId ? getAgentHarness(agentId) : undefined;
  } catch (error) {
    log.warn(
      `evt=harness-mcp-servers-unread session=${params.sessionKey} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return NONE;
  }
  if (!row || row.mcpServers.length === 0) {
    return NONE;
  }
  const result = await buildHarnessSessionMcpServers({
    registry: normalizeConfiguredMcpServers(params.cfg.mcp?.servers),
    names: row.mcpServers,
    quirks: harnessDefinition(row.harness).mcp.quirks,
    fillRef: harnessMcpSecretFiller(params.sessionKey),
  });
  log.info(
    `evt=harness-mcp-servers session=${params.sessionKey} agent=${row.agentId} given=${result.servers.length} left_out=${result.notices.length}`,
  );
  return result;
}
