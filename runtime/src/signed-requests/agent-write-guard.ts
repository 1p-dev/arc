/**
 * Destinations are chosen by the operator, never by an agent.
 *
 * An agent reaches the config through `site_admin` and through the config
 * RPCs, and both may write any section a person may. These are the facts a
 * signed request depends on, and an agent's write that changes any of them is
 * refused, whatever else it changes:
 *
 *   - `signedRequests`, the approved destinations themselves;
 *   - every MCP server bound to one (`auth: "instance-signature"`), before or
 *     after the write. Binding a server to a destination makes its tools sign
 *     for every agent that loads MCP servers, so adding, changing or removing
 *     one is the operator's decision too.
 *
 * The comparison is by value and pure, so both writers ask the same question.
 */

import { isDeepStrictEqual } from "node:util";
import { asksForInstanceSignature, ownField } from "./mcp-auth.js";

function mcpServers(config: unknown): Record<string, unknown> {
  const servers = ownField(ownField(config, "mcp"), "servers");
  return servers !== null && typeof servers === "object" && !Array.isArray(servers)
    ? (servers as Record<string, unknown>)
    : {};
}

function signatureBoundMcpServers(config: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mcpServers(config)).filter(([, server]) => asksForInstanceSignature(server)),
  );
}

/** The config paths an agent's write would change that only the operator may change. Empty when there are none. */
export function changedOperatorOnlySignedRequestPaths(before: unknown, after: unknown): string[] {
  const changed: string[] = [];
  if (!isDeepStrictEqual(ownField(before, "signedRequests") ?? null, ownField(after, "signedRequests") ?? null)) {
    changed.push("signedRequests");
  }
  const beforeBound = signatureBoundMcpServers(before);
  const afterBound = signatureBoundMcpServers(after);
  const afterServers = mcpServers(after);
  const names = new Set([...Object.keys(beforeBound), ...Object.keys(afterBound)]);
  for (const name of [...names].toSorted()) {
    const next = Object.hasOwn(afterBound, name) ? afterBound[name] : afterServers[name];
    if (!isDeepStrictEqual(beforeBound[name] ?? null, next ?? null)) {
      changed.push(`mcp.servers.${name}`);
    }
  }
  return changed;
}

export const SIGNED_REQUESTS_AGENT_WRITE_REFUSAL =
  "signed-request destinations, and the MCP servers bound to them, are the operator's to change (Admin, or the config file); an agent cannot add, change or remove them";
