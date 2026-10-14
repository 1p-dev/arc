/**
 * The API-key scope vocabulary, as the API keys page needs it.
 *
 * A copy across the wire: the owner is runtime/src/canon/api-key-scopes.ts,
 * and runtime/src/canon/api-key-scopes.ui-parity.test.ts fails when the two
 * drift. The page adds only what the runtime has no use for: the words an
 * operator reads beside each harness scope.
 */

export const API_KEY_SERVICE_SCOPES = ["completions", "history.read", "phone-line"] as const;

export const MCP_SCOPES = [
  "mcp.read",
  "mcp.chat",
  "mcp.decide",
  "mcp.notify",
  "mcp.memory",
  "mcp.owner",
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

export const API_KEY_SCOPES: readonly string[] = [...API_KEY_SERVICE_SCOPES, ...MCP_SCOPES];

const MCP_SCOPE_SET: ReadonlySet<string> = new Set(MCP_SCOPES);

export function isMcpScope(value: unknown): value is McpScope {
  return typeof value === "string" && MCP_SCOPE_SET.has(value);
}

/**
 * What each harness scope lets the harness do, in the order the page offers
 * them. `mcp.owner` is the owner switch, offered on its own with a warning,
 * so it is not in this list.
 */
export const MCP_SCOPE_CHOICES: ReadonlyArray<{ scope: Exclude<McpScope, "mcp.owner">; label: string; hint: string }> = [
  { scope: "mcp.read", label: "Read", hint: "See agents, chats and the decisions waiting for you." },
  { scope: "mcp.chat", label: "Chat", hint: "Start chats with agents and add messages to them." },
  { scope: "mcp.decide", label: "Decide", hint: "Answer the decisions waiting for you." },
  { scope: "mcp.notify", label: "Notify", hint: "Send you a notification." },
  { scope: "mcp.memory", label: "Memory", hint: "Search and read what Player One knows." },
];

/** The owner switch's name wherever a key's scopes are listed. */
export const MCP_OWNER_LABEL = "Owner";

/** A harness scope in the operator's words: its choice label, or Owner. */
export function mcpScopeLabel(scope: string): string {
  if (scope === "mcp.owner") return MCP_OWNER_LABEL;
  return MCP_SCOPE_CHOICES.find((choice) => choice.scope === scope)?.label ?? scope;
}
