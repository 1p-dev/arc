import { harnessAgentHome } from "../../agents/agent-harness/start-target.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { listAgentOwnMcpServers } from "../../agents/harness-mcp-own-store.js";
import { ownMcpServerMayRun } from "../../agents/harness-permissions/index.js";
import { harnessDefinition, type HarnessId } from "../../canon/harnesses/index.js";
import { checkAgentMcpServer } from "../../config/agent-mcp-server-check.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { harnessMcpSecretFiller } from "../../vault/harness-mcp-secrets.js";
import { readAcpSessionEntry } from "../runtime/session-meta.js";
import { buildHarnessSessionMcpServers, type HarnessSessionMcpServers } from "./harness-mcp-servers.js";

/**
 * The MCP servers one session of a harness agent starts with, for the ACP
 * client's `session/new` (and load and resume, which take the list again):
 * the agent's selection from the registry (its `agent_harness` row), then the
 * servers it added for itself (`agents/harness-mcp-own-store.ts`), through
 * its harness's MCP step (`harness-mcp-servers.ts`), with `vault:{id}` values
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
  /** The session's bound harness when it differs from the agent row's default harness. */
  harness?: HarnessId;
  /** The agent's own servers (`agents/harness-mcp-own-store.ts`); a test hands in its own. */
  listOwn?: typeof listAgentOwnMcpServers;
  /** The agent's home, which a path in its own server must stay inside; a test hands in its own. */
  homeOf?: (agentId: string) => string;
}): Promise<HarnessSessionMcpServers> {
  const listOwn = params.listOwn ?? listAgentOwnMcpServers;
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
  if (!row) {
    return NONE;
  }
  // Its own servers after the registry's it is given.
  let own: ReturnType<typeof listAgentOwnMcpServers> = [];
  try {
    own = listOwn(row.agentId);
  } catch (error) {
    // Its registry servers still go; the ones of its own wait for a store that reads.
    log.warn(
      `evt=harness-mcp-own-servers-unread session=${params.sessionKey} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
  }
  if (row.mcpServers.length === 0 && own.length === 0) {
    return NONE;
  }
  const registry = normalizeConfiguredMcpServers(params.cfg.mcp?.servers);
  // Each checked again as this image's rule reads it, with its home: a row an older image wrote, or one whose name
  // the registry has since taken, is left out with a notice. A registry server is the operator's, given only to whom
  // they select it for, so an own server is never swapped for the registry's under its name.
  const home = (params.homeOf ?? harnessAgentHome)(row.agentId);
  const registryNames = new Set(Object.keys(registry));
  const kept: Array<{ name: string; entry: Record<string, unknown> }> = [];
  const ownNotices: string[] = [];
  for (const server of own) {
    const checked = checkAgentMcpServer({ name: server.name, server: server.entry, home, registryNames });
    if (!checked.ok) {
      ownNotices.push(`Your own MCP server ${server.name} was left out: ${checked.reason}.`);
    } else if (!ownMcpServerMayRun({ ...checked, approval: server.approval }, row)) {
      // A key, or a command run outside the harness's sandbox, reaches an own server only through the operator's
      // yes, whatever wrote the row (`harness-permissions/mcp-servers.ts`).
      ownNotices.push(
        `Your own MCP server ${server.name} was left out: it waits for the operator's yes, which it does not have.`,
      );
    } else {
      kept.push({ name: checked.name, entry: checked.entry });
    }
  }
  let sessionHarness: HarnessId = params.harness ?? row.harness;
  if (!params.harness) {
    try {
      const entry = readAcpSessionEntry({ sessionKey: params.sessionKey, cfg: params.cfg })?.entry;
      const target = readSessionTarget({ sessionKey: params.sessionKey, entry });
      if (target.status === "valid" && target.target.kind === "harness") {
        sessionHarness = target.target.harness;
      }
    } catch {
      // Fall back to the agent row's harness when the session entry cannot be read.
    }
  }
  const result = await buildHarnessSessionMcpServers({
    registry: { ...registry, ...Object.fromEntries(kept.map((server) => [server.name, server.entry])) },
    names: [...row.mcpServers, ...kept.map((server) => server.name)],
    quirks: harnessDefinition(sessionHarness).mcp.quirks,
    fillRef: harnessMcpSecretFiller(params.sessionKey),
  });
  result.notices.push(...ownNotices);
  log.info(
    `evt=harness-mcp-servers session=${params.sessionKey} agent=${row.agentId} given=${result.servers.length} left_out=${result.notices.length}`,
  );
  return result;
}
