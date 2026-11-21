/**
 * Who may give a harness agent which MCP server (harness agents plan,
 * decision 13: "with Frank's yes for any that needs a secret").
 *
 * - A server from the registry that needs a secret is the operator's to give
 *   (`mcpServerNeedsSecret`): an agent changing a harness agent's servers may
 *   not add one (`settings.ts`), and the page marks it operator-only.
 * - A server an agent adds for itself is only a harness agent's
 *   (`mayHaveOwnMcpServers`), and one that names a Vault key needs the
 *   operator's yes on a card first (`ownMcpServerNeedsOperator`), and at each
 *   session start it runs only with that yes recorded (`ownMcpServerMayRun`).
 *
 * What an entry may contain (launchers, arguments, paths, hosts) is the entry
 * checker's (`config/agent-mcp-server-check.ts`), the one validation every door
 * already runs.
 */

import { OPERATOR_APPROVAL_PREFIX } from "../harness-mcp-own-store.js";

/**
 * Whether a server needs a secret to run: anything in its environment or
 * headers, a vault reference, or a signed connection. An agent adds only a
 * server that needs none.
 */
export function mcpServerNeedsSecret(server: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!server) {
    return true;
  }
  const filled = (value: unknown) => typeof value === "object" && value !== null && Object.keys(value).length > 0;
  return (
    filled(server.env) ||
    filled(server.headers) ||
    server.auth !== undefined ||
    JSON.stringify(server).includes("vault:")
  );
}

/** Why an agent that is no harness agent adds no server of its own. */
export const OWN_MCP_SERVERS_REFUSAL = "only a harness agent has MCP servers of its own";

/** Only a harness agent, the one whose row names a harness, has MCP servers of its own. */
export function mayHaveOwnMcpServers<T extends string>(harness: T | undefined): harness is T {
  return harness !== undefined && harness !== "";
}

/** A server an agent adds for itself waits for the operator's yes when it names a Vault key. */
export function ownMcpServerNeedsOperator(vaultItems: readonly string[]): boolean {
  return vaultItems.length > 0;
}

/** Whether an own server runs at a session's start: one with a key only on the operator's recorded yes. */
export function ownMcpServerMayRun(server: { vaultItems: readonly string[]; approval: string }): boolean {
  return !ownMcpServerNeedsOperator(server.vaultItems) || server.approval.startsWith(OPERATOR_APPROVAL_PREFIX);
}
