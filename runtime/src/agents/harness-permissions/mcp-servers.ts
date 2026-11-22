/**
 * Who may give a harness agent which MCP server (harness agents plan,
 * decision 13: "with Frank's yes for any that needs a secret").
 *
 * - A server from the registry that needs a secret is the operator's to give
 *   (`mcpServerNeedsSecret`): an agent changing a harness agent's servers may
 *   not add one (`settings.ts`), and the page marks it operator-only.
 * - A server an agent adds for itself is only a harness agent's
 *   (`mayHaveOwnMcpServers`). One that names a Vault key needs the operator's
 *   yes on a card first, and so does a local one (a command it runs) for an
 *   agent that may not change anything (its folder only, or nothing), since
 *   such a server runs as a plain process outside the harness's folder sandbox
 *   and its read-only setting (security review of arc/ha-int, H2; the
 *   orchestrator's ruling: only an agent that may change anything already runs
 *   any command with the same rights). At each session start an own server runs only with
 *   that yes recorded where it needs one (`ownMcpServerMayRun`).
 * - Creation and change hold a registry server to the same rule
 *   (`mcpServerNeedsSecret`), which reads a secret in its `url` and `args` as
 *   an agent's own server's check does (review, M9).
 *
 * What an entry may contain (launchers, arguments, paths, hosts) is the entry
 * checker's (`config/agent-mcp-server-check.ts`), the one validation every door
 * already runs.
 */

import { mcpServerCarriesCredential } from "../../config/agent-mcp-server-check.js";
import { scopeOf } from "../agent-harness/scope.js";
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
    JSON.stringify(server).includes("vault:") ||
    mcpServerCarriesCredential(server)
  );
}

/** Why an agent that is no harness agent adds no server of its own. */
export const OWN_MCP_SERVERS_REFUSAL = "only a harness agent has MCP servers of its own";

/** Only a harness agent, the one whose row names a harness, has MCP servers of its own. */
export function mayHaveOwnMcpServers<T extends string>(harness: T | undefined): harness is T {
  return harness !== undefined && harness !== "";
}

/** What decides whether an own server needs the operator: what it is, and the agent's reach and read-only. */
export type OwnMcpServerFacts = { kind: "local" | "remote"; vaultItems: readonly string[] };
export type OwnMcpServerAgent = { reach: "folder" | "computer"; readOnly: boolean };

/**
 * A server an agent adds for itself waits for the operator's yes when it names a Vault key, or when it is local
 * and the agent may not change anything (`agent-harness/scope.ts`: folder or nothing).
 */
export function ownMcpServerNeedsOperator(server: OwnMcpServerFacts, agent: OwnMcpServerAgent): boolean {
  if (server.vaultItems.length > 0) {
    return true;
  }
  return server.kind === "local" && scopeOf(agent) !== "anything";
}

/** Whether an own server runs at a session's start: one that needs the operator only on their recorded yes. */
export function ownMcpServerMayRun(
  server: OwnMcpServerFacts & { approval: string },
  agent: OwnMcpServerAgent,
): boolean {
  return !ownMcpServerNeedsOperator(server, agent) || server.approval.startsWith(OPERATOR_APPROVAL_PREFIX);
}
