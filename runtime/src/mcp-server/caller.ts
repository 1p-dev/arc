import { isMcpScope, type McpScope } from "../canon/api-key-scopes.js";
import type { ApiKeyCaller } from "../gateway/api-key-caller.js";
import type { ApiKeyRecord } from "../gateway/api-keys-store.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";
import type { McpSeatPrincipal } from "./seat-principal.js";
import { MCP_ANY_SCOPE, type McpToolDefinition } from "./tool-definition.js";

/**
 * Who authenticated a `/mcp` request: a harness's API key, the credential of
 * a harness session Player One started (`harness-session/credential.ts`), or a
 * machine seat's key, built from its `seat_keys` row (`seat-principal.ts`).
 */
export type McpPrincipal =
  | { kind: "key"; key: ApiKeyRecord }
  | { kind: "harness-session"; session: HarnessSessionPrincipal }
  | { kind: "seat"; seat: McpSeatPrincipal };

/**
 * The tools a key's scopes open, in the order `tools/list` shows them. A tool
 * of scope `any` is open to every key.
 */
export function toolsForScopes(
  tools: readonly McpToolDefinition[],
  scopes: readonly McpScope[],
): readonly McpToolDefinition[] {
  return tools.filter((tool) => tool.scope === MCP_ANY_SCOPE || scopes.includes(tool.scope));
}

/**
 * Whether a resolved key may use `/mcp` at all: it holds an MCP scope and has
 * a contact to speak as. The store never makes an MCP key without a contact;
 * this holds if a row is edited by hand.
 */
export function isHarnessKey(record: ApiKeyRecord): boolean {
  return record.scopes.some(isMcpScope) && Boolean(record.contactId);
}

/**
 * The caller a resolved harness key calls the gateway as.
 *
 * Built here, from the key's own row, and nowhere else: nothing a harness
 * sends can name another caller or widen what this one may reach. The method
 * allowlist is the union of `methods` over the tools the key's scopes open,
 * so a scope opens exactly the RPCs its tools call. A key that is not a
 * harness key gets no caller.
 */
export function buildApiKeyCaller(record: ApiKeyRecord, tools: readonly McpToolDefinition[]): ApiKeyCaller | null {
  if (!isHarnessKey(record) || !record.contactId) {
    return null;
  }
  const scopes = record.scopes.filter(isMcpScope);
  return {
    keyId: record.id,
    contactId: record.contactId,
    displayName: record.name,
    scopes,
    allowedMethods: new Set(toolsForScopes(tools, scopes).flatMap((tool) => tool.methods)),
  };
}
