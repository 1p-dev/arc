/**
 * What an agent may do with its MCP tools: the policy half of
 * `../registry/mcp-catalogue.ts`.
 *
 * An MCP server is granted by the operator's config (`mcp.servers`, or a
 * bundle plugin they enabled), not by the agent's tool policy, and no policy
 * lists an MCP tool by name: before the tools went behind loading, every one
 * of them rode every turn whatever the allowlist said. Applying the allowlist
 * as it stands would take every MCP tool from every managed agent, main
 * included. So the server's config stays the grant, and the agent's policy can
 * still take tools away: a closed policy (an empty allowlist: `deny: ["*"]`,
 * an imported agent, an unreadable config) permits none, and a name in the
 * agent's `deny` is out.
 *
 * The readers that ask "may this agent load X" (`tools_load`, the hydrated
 * attach, the catalogue, `tools_search`) read the allowlist through
 * `readAgentToolLoadCeiling`, so a permitted MCP tool clears the same gate as
 * a registry tool, and the run's turn decider gets the same names
 * (`pi-embedded-runner/run/bundle-mcp-turn.ts`).
 */

import { getTool } from "../registry/catalog.js";
import { findAgentMcpTool, listAgentMcpTools } from "../registry/mcp-catalogue.js";
import { readAgentToolAllowlist, readAgentToolPolicySync } from "./allowlist.js";
import { type AllowlistTurnContext, operatorLastGoodAllowlistOptions } from "./operator-last-good-turn.js";
import { isOwnerOnlyToolName } from "./owner-only.js";

/** The MCP tool names an agent's policy leaves it: none under a closed policy, and none it denies. */
export function permittedMcpToolNames(
  names: readonly string[],
  policy: { allowlist: Iterable<string> | null; deny?: readonly string[] },
): string[] {
  if (policy.allowlist !== null && isEmpty(policy.allowlist)) {
    return [];
  }
  const deny = new Set(policy.deny ?? []);
  if (deny.has("*")) {
    return [];
  }
  return names.filter((name) => !deny.has(name));
}

function isEmpty(values: Iterable<string>): boolean {
  for (const _ of values) {
    return false;
  }
  return true;
}

/**
 * The agent's allowlist with its permitted MCP tools on it: what a load and a
 * search check. Null stays null (an agent with no policy is unclamped).
 */
export async function readAgentToolLoadCeiling(
  agentId: string,
  turnContext?: AllowlistTurnContext,
): Promise<Set<string> | null> {
  const allowlistOpts = operatorLastGoodAllowlistOptions(agentId, turnContext);
  const allowlist = allowlistOpts
    ? await readAgentToolAllowlist(agentId, allowlistOpts)
    : await readAgentToolAllowlist(agentId);
  const names = listAgentMcpTools(agentId).map((tool) => tool.name);
  if (allowlist === null || names.length === 0) {
    return allowlist;
  }
  const permitted = permittedMcpToolNames(names, {
    allowlist,
    deny: (allowlistOpts ? readAgentToolPolicySync(agentId, allowlistOpts) : readAgentToolPolicySync(agentId))?.deny,
  });
  return permitted.length > 0 ? new Set([...allowlist, ...permitted]) : allowlist;
}

/** A name the agent can load: a registered tool, or one of its MCP tools. */
export function agentToolExists(agentId: string): (name: string) => boolean {
  return (name) => getTool(name) !== undefined || findAgentMcpTool(agentId, name) !== undefined;
}

/** Owner-only for this agent: the registry's owner-only names, and a signed server's tools. */
export function agentToolIsOwnerOnly(agentId: string): (name: string) => boolean {
  return (name) => isOwnerOnlyToolName(name) || findAgentMcpTool(agentId, name)?.ownerOnly === true;
}

/** The description a load result summarizes: the registry's, else the MCP tool's. */
export function agentToolDescription(agentId: string, name: string): string | undefined {
  return getTool(name)?.description ?? findAgentMcpTool(agentId, name)?.description;
}
