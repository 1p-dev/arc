import type { McpScope } from "../canon/api-key-scopes.js";
import type { GatewayClient } from "./server-methods/types.js";

/**
 * A coding harness calling the gateway through `/mcp` with its API key.
 *
 * Built by the server from the resolved key, carried on the synthetic client
 * as `internal.apiKeyCaller`, and never read from the wire. The harness is its
 * own contact (`contactId`, channel `mcp`, address `keyId`); what it says is
 * attributed to that contact, never to the operator
 * (private-repo/1p/plans/easy-mcp/PLAN.md, decisions 3 and 5).
 */
export type ApiKeyCaller = {
  /** The key's id (`ak_...`), also the harness contact's address on channel `mcp`. */
  keyId: string;
  contactId: string;
  /** The key's name, which is the contact's display name. */
  displayName: string;
  scopes: readonly McpScope[];
  /** The exact gateway methods this caller may reach; checked before any operator scope. */
  allowedMethods: ReadonlySet<string>;
};

/**
 * Who is calling a gateway method. `connection` is every caller that is not a
 * harness key: the RPC behaves exactly as it did before `/mcp` existed.
 */
export type CallerIdentity = { kind: "connection" } | { kind: "api-key"; caller: ApiKeyCaller };

/** The one reader of "who is calling". An RPC that attributes asks this, never `internal` directly. */
export function resolveCallerIdentity(client: GatewayClient | null | undefined): CallerIdentity {
  const caller = client?.internal?.apiKeyCaller;
  return caller ? { kind: "api-key", caller } : { kind: "connection" };
}

export function callerHasScope(caller: ApiKeyCaller, scope: McpScope): boolean {
  return caller.scopes.includes(scope);
}
